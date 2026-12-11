import { ExecutionCleanupError, ExecutionDeadlineError, withExecutionDeadline } from "./execution-deadline.js";
import { resolve } from "node:path";
import type { ExecutionManager } from "./execution.js";
import type { ActiveOrchestratorSession } from "./sandbox-session.js";

export interface GuestStartInput {
  workspace: string;
  boxName: string;
  manager: ExecutionManager;
  ephemeral?: boolean;
}

export interface GuestPoolOptions {
  /** Maximum resident guests, including booting and uncertain retirement. */
  capacity: number;
  /** Maximum unresolved native boot operations; independent of resident slots. */
  maxConcurrentBoots?: number;
  bootTimeoutMs?: number;
  closeTimeoutMs?: number;
  onUnconfirmed?(error: unknown): void;
  boxName(slot: number): string;
  createManager(): ExecutionManager;
  start(input: GuestStartInput): Promise<ActiveOrchestratorSession>;
}

export interface GuestLease {
  readonly workspace: string;
  readonly manager: ExecutionManager;
  retain(): () => void;
  release(): void;
}

interface Guest {
  readonly workspace: string;
  readonly slot: number;
  readonly manager: ExecutionManager;
  readonly starting: Promise<ActiveOrchestratorSession>;
  readonly started: () => boolean;
  readonly rawStarting: Promise<ActiveOrchestratorSession>;
  booted: boolean;
  users: number;
  lastReleasedAt: number;
}

/**
 * BoxLite guests keyed by the one host workspace each mounts.
 *
 * A guest only ever sees its own thread's directory, so concurrent runs on
 * different threads need different guests. Runs on the same workspace share
 * one; Project runs may use it concurrently. An idle guest
 * stays booted for reuse and is replaced, least recently used first, only
 * when another workspace needs its slot; a guest someone is using is never
 * stopped underneath them.
 */
export class GuestPool {
  private readonly guests = new Map<string, Guest>();
  private readonly freeSlots: number[];
  private readonly fencedSlots = new Set<number>();
  private waiters = new Set<() => void>();
  private closed = false;
  private booting = 0;
  private stalledBoots = 0;
  private readonly bootLimit: number;
  private readonly retiring = new Set<Promise<void>>();

  constructor(private readonly options: GuestPoolOptions) {
    const capacity = options.capacity;
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Guest capacity must be a positive integer.');
    this.bootLimit = options.maxConcurrentBoots ?? capacity;
    if (!Number.isSafeInteger(this.bootLimit) || this.bootLimit < 1) throw new Error('Guest boot capacity must be a positive integer.');
    this.freeSlots = Array.from({ length: capacity }, (_, slot) => slot);
  }

  /** Lease the guest that mounts `hostWorkspace`, booting one if needed. */
  async acquire(hostWorkspace: string, signal?: AbortSignal, ephemeral?: boolean): Promise<GuestLease> {
    const workspace = resolve(hostWorkspace);
    for (;;) {
      this.assertOpen(signal);
      const guest = this.guests.get(workspace) ?? this.claimSlot(workspace, ephemeral);
      if (guest) return this.lease(guest, signal);
      if (this.fencedSlots.size === this.options.capacity || this.stalledBoots === this.bootLimit) {
        throw new Error("No usable BoxLite guest slots remain. A previous boot or cleanup is unconfirmed.");
      }
      await this.nextRelease(signal);
    }
  }

  /**
   * Lease any running guest, booting one on `fallbackWorkspace` only when none
   * exists. For workspace-agnostic work (agent preflight, model discovery) that
   * must not wait for a run to finish just to borrow a slot.
   */
  async acquireAny(fallbackWorkspace: string, signal?: AbortSignal): Promise<GuestLease> {
    this.assertOpen(signal);
    // Prefer a guest that is already up; one still booting may yet fail.
    const booted = [...this.guests.values()].find((guest) => guest.booted);
    return booted ? this.lease(booted, signal) : this.acquire(fallbackWorkspace, signal);
  }

  /** Whether `acquireAny` would borrow a booted guest instead of booting one. */
  hasBootedGuest(): boolean {
    return !this.closed && [...this.guests.values()].some((guest) => guest.booted);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.wake();
    const guests = [...this.guests.values()];
    this.guests.clear();
    await withExecutionDeadline(Promise.all([...guests.map((guest) => stopGuest(guest)), ...this.retiring]),
      this.options.closeTimeoutMs ?? 10_000, "Guest pool shutdown");
  }

  private claimSlot(workspace: string, ephemeral?: boolean): Guest | undefined {
    if (this.booting >= this.bootLimit) return undefined;
    const free = this.freeSlots.shift();
    if (free !== undefined) return this.boot(workspace, free, ephemeral);
    const idle = [...this.guests.values()]
      .filter((guest) => guest.users === 0 && guest.booted)
      .sort((left, right) => left.lastReleasedAt - right.lastReleasedAt)[0];
    if (!idle) return undefined;
    this.guests.delete(idle.workspace);
    return this.boot(workspace, idle.slot, ephemeral, stopGuest(idle));
  }

  private boot(workspace: string, slot: number, ephemeral?: boolean, previous: Promise<void> = Promise.resolve()): Guest {
    const manager = this.options.createManager();
    const boxName = this.options.boxName(slot);
    // The replaced guest owns this slot's box name until it has stopped.
    let started = false;
    let pending = true;
    let stalled = false;
    this.booting++;
    const rawStarting = previous.then(() => {
      started = true;
      return this.options.start({ workspace, boxName, manager, ephemeral });
    }).finally(() => {
      pending = false;
      this.booting--;
      if (stalled) this.stalledBoots--;
      this.wake();
    });
    const starting = withExecutionDeadline(rawStarting, this.options.bootTimeoutMs ?? 60_000, "Guest boot");
    const guest: Guest = { workspace, slot, manager, starting, rawStarting, started: () => started, booted: false, users: 0, lastReleasedAt: 0 };
    this.guests.set(workspace, guest);
    void starting.then(() => { guest.booted = true; this.wake(); }, (error: unknown) => {
      if (this.guests.get(workspace) === guest) this.guests.delete(workspace);
      if (error instanceof ExecutionDeadlineError) {
        // The timeout is not exit proof. Cleanup a late boot before reusing its slot.
        this.fencedSlots.add(slot);
        if (pending) {
          stalled = true;
          this.stalledBoots++;
        }
        this.options.onUnconfirmed?.(error);
        const retirement = stopGuest(guest);
        this.retiring.add(retirement);
        void retirement.then(() => {
          this.retiring.delete(retirement);
          this.fencedSlots.delete(slot);
          if (!this.closed) this.freeSlots.push(slot);
          this.wake();
        }, failure => { this.options.onUnconfirmed?.(failure); });
      } else if (started && !(error instanceof ExecutionCleanupError)) {
        if (!this.closed) this.freeSlots.push(slot);
      } else {
        this.fencedSlots.add(slot);
        this.options.onUnconfirmed?.(error);
      }
      this.wake();
    });
    return guest;
  }

  private async lease(guest: Guest, signal?: AbortSignal): Promise<GuestLease> {
    const release = this.hold(guest);
    try {
      await waitForGuest(guest.starting, signal);
      this.assertOpen(signal);
    } catch (error) {
      release();
      throw error;
    }
    let released = false;
    return {
      workspace: guest.workspace,
      manager: guest.manager,
      retain: () => {
        if (released) throw new Error("Guest lease has been released.");
        return this.hold(guest);
      },
      release: () => {
        if (released) return;
        released = true;
        release();
      },
    };
  }

  private hold(guest: Guest): () => void {
    guest.users++;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      guest.users--;
      guest.lastReleasedAt = performance.now();
      this.wake();
    };
  }

  private nextRelease(signal?: AbortSignal): Promise<void> {
    return new Promise((resolveWait) => {
      const done = (): void => {
        this.waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolveWait();
      };
      this.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = new Set();
    for (const waiter of waiters) waiter();
  }

  private assertOpen(signal?: AbortSignal): void {
    if (this.closed) throw new Error("BoxLite guest pool is closed.");
    if (signal?.aborted) throw new Error("Guest acquisition cancelled.");
  }
}

async function stopGuest(guest: Guest): Promise<void> {
  let active: ActiveOrchestratorSession;
  try { active = await guest.rawStarting; }
  catch (error) { if (!guest.started() || error instanceof ExecutionCleanupError) throw error; return; } // Startup owns cleanup on failure.
  // A teardown failure must not be mistaken for a free slot.
  await active.close();
}

async function waitForGuest<T>(starting: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return starting;
  if (signal.aborted) throw new Error("Guest acquisition cancelled.");
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("Guest acquisition cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([starting, aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";

type Route = "poll" | "diagnostics";
interface Sample {
  requestId: string;
  at: number;
  waitMs: number;
  elapsedMs: number;
  loopDelayMs: number;
  reused?: boolean;
  lookupMs?: number;
  tcpMs?: number;
  tlsMs?: number;
  sendMs?: number;
  headersMs?: number;
  serverMs?: number;
  status?: number;
  error?: "socket" | "timeout" | "http" | "other";
}
interface History {
  requests: number;
  failures: number;
  recoveries: number;
  last?: Sample;
  lastFailure?: Sample;
}

const context = new AsyncLocalStorage<string>();

// Undici can send a queued request from another request's async context.
// Bind by request object at creation and confirm the socket before using timings.
function traceConnection(sample: Sample, elapsed: () => number): () => void {
  const requests = new WeakSet<object>();
  const created = channel("undici:request:create");
  const opened = channel("net.client.socket");
  const sent = channel("undici:client:sendHeaders");
  let socket: Socket | undefined;
  let lookup: number | undefined;
  let connected: number | undefined;
  let secured: number | undefined;
  const lookupDone = () => { lookup = elapsed(); };
  const connectedDone = () => { connected = elapsed(); };
  const securedDone = () => { secured = elapsed(); };
  const onCreate = (data: unknown) => {
    if (context.getStore() === sample.requestId) requests.add((data as { request: object }).request);
  };
  const onOpen = (data: unknown) => {
    if (socket || context.getStore() !== sample.requestId) return;
    socket = (data as { socket: Socket }).socket;
    socket.once("lookup", lookupDone);
    socket.once("connect", connectedDone);
    socket.once("secureConnect", securedDone);
  };
  const onSend = (data: unknown) => {
    const message = data as { request: object; socket: Socket };
    if (!requests.has(message.request)) return;
    sample.sendMs = elapsed();
    sample.reused = message.socket.bytesWritten > 0;
    if (socket !== message.socket || sample.reused) return;
    sample.lookupMs = lookup;
    sample.tcpMs = connected;
    sample.tlsMs = secured;
  };
  created.subscribe(onCreate);
  opened.subscribe(onOpen);
  sent.subscribe(onSend);
  return () => {
    created.unsubscribe(onCreate);
    opened.unsubscribe(onOpen);
    sent.unsubscribe(onSend);
    socket?.off("lookup", lookupDone);
    socket?.off("connect", connectedDone);
    socket?.off("secureConnect", securedDone);
  };
}

/** Per-process summaries for the private diagnostic file only. Never retain URLs or bodies. */
export class TransportTiming {
  private readonly routes: Record<Route, History> = {
    poll: { requests: 0, failures: 0, recoveries: 0 },
    diagnostics: { requests: 0, failures: 0, recoveries: 0 },
  };

  private slowPollsRemaining = 0;

  // Borrow time from the server wait, never extend the overall deadline.
  pollBudget(waitMs: number, heartbeatMs: number) {
    const responseMs = Math.max(2_000, Math.min(waitMs, heartbeatMs, 5_000));
    const reserve = this.slowPollsRemaining && waitMs >= 15_000 && heartbeatMs >= 5_000 ? 5_000 : 0;
    return { waitMs: waitMs - reserve, timeoutMs: waitMs + responseMs };
  }

  snapshot() {
    return { poll: { ...this.routes.poll }, diagnostics: { ...this.routes.diagnostics } };
  }

  async measure<T>(route: Route, waitMs: number, backend: typeof fetch, action: (send: typeof fetch) => Promise<T>): Promise<T> {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const sample: Sample = { requestId: randomUUID(), at: Date.now(), waitMs, elapsedMs: 0, loopDelayMs: 0 };
    const detach = traceConnection(sample, elapsed);
    let lastTick = 0;
    const tick = () => {
      const now = elapsed();
      sample.loopDelayMs = Math.max(sample.loopDelayMs, now - lastTick - 250);
      lastTick = now;
    };
    const timer = setInterval(tick, 250).unref();
    let signal: AbortSignal | null | undefined;
    let cancelled = false;
    try {
      return await action(async (input, init) => {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set("X-Relay-Request-Id", sample.requestId);
        signal = init?.signal;
        const response = await context.run(sample.requestId, () => backend(input, { ...init, headers }));
        sample.headersMs = elapsed();
        sample.status = response.status;
        const app = /(?:^|,)\s*app;dur=(\d{1,10}(?:\.\d{1,6})?)(?:,|$)/.exec(response.headers.get("Server-Timing") ?? "");
        if (app) sample.serverMs = Number(app[1]);
        return response;
      });
    } catch (error) {
      const reason = signal?.aborted ? signal.reason : error;
      const timeout = reason instanceof Error && reason.name === "TimeoutError";
      cancelled = !!signal?.aborted && !timeout;
      sample.error = timeout ? "timeout" : sample.status && sample.status >= 400 ? "http"
        : error instanceof Error && (error.cause as NodeJS.ErrnoException | undefined)?.code === "UND_ERR_SOCKET" ? "socket" : "other";
      throw error;
    } finally {
      clearInterval(timer);
      detach();
      tick();
      sample.elapsedMs = elapsed();
      if (!cancelled) {
        if (route === "poll" && waitMs > 0) {
          const overhead = sample.serverMs === undefined ? 0 : sample.elapsedMs - sample.serverMs;
          if (sample.error === "timeout" || sample.error === "socket" || overhead > 2500) {
            this.slowPollsRemaining = 3;
          } else if (!sample.error && this.slowPollsRemaining) this.slowPollsRemaining--;
        }
        const stats = this.routes[route];
        stats.requests++;
        if (sample.error) {
          stats.failures++;
          stats.lastFailure = sample;
        } else if (stats.last?.error) stats.recoveries++;
        stats.last = sample;
      }
    }
  }
}

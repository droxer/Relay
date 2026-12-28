import { readThreadDetail } from "../src/lib/threadDetailQuery";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { RelaySession } from "../src/types";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionEvents } from "../src/hooks/useSessionEvents";
import { getSession, RelayApiError } from "../src/api";
import { isSessionStreamConnected } from "../src/lib/sessionStreamStatus";
import { isThreadRunInFlight } from "../src/lib/threadRunning";
vi.mock("../src/api", () => ({ getSession: vi.fn(), RelayApiError: class extends Error { constructor(message: string, public status: number) { super(message); } } }));
const { deferFrame } = vi.hoisted(() => ({ deferFrame: { current: false } }));
vi.mock("../src/lib/frameScheduler", () => ({
  browserFrameSchedulerHost: () => ({}),
  createFrameScheduler: () => {
    let handle: ReturnType<typeof setTimeout> | undefined;
    return {
      request: (callback: () => void) => {
        if (!deferFrame.current) callback();
        else handle ??= setTimeout(callback, 16);
      },
      cancel: () => clearTimeout(handle),
    };
  },
}));
const key = ["relay", "sessions"];
const initial = { id: "live", status: "running", events: [], agentRuns: [], artifacts: [] };
class Source {
  static CLOSED = 2;
  readyState = 1;
  close = vi.fn();
  onmessage!: (event: { data: string; lastEventId?: string }) => void;
  onerror!: () => void;
  onopen!: () => void;
  listeners = new Map<string, (event: { data: string }) => void>();
  addEventListener(type: string, listener: (event: { data: string }) => void) { this.listeners.set(type, listener); }
  constructor(public url: string) { sources.push(this); }
}
let sources: Source[] = [];
function setup(enabled = true) {
  vi.useFakeTimers(); sources = []; vi.stubGlobal("EventSource", Source);
  const client = new QueryClient();
  client.setQueryData(key, [initial]);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const view = renderHook(({ id }) => useSessionEvents(id, enabled), { wrapper, initialProps: { id: "live" } });
  return { client, view };
}
afterEach(() => { deferFrame.current = false; vi.useRealTimers(); vi.unstubAllGlobals(); });

it("refreshes authoritative execution immediately after a terminal event, even after the stream unmounts", async () => {
  const { client, view } = setup();
  const event = { id: "end", type: "session.completed", sessionId: "live", timestamp: "2026-09-09T00:00:00Z", outcome: "done" };
  const running = { ...initial, execution: { phase: "running" } };
  const settled = { ...running, status: "completed", phase: "completed", execution: { phase: "terminal" }, events: [event] };
  client.setQueryData(key, [running]);
  let resolve!: (session: RelaySession) => void;
  vi.mocked(getSession).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  act(() => sources[0].onmessage({ data: JSON.stringify(event) }));
  expect(getSession).toHaveBeenCalled();
  view.unmount();
  await act(async () => resolve(settled as RelaySession));
  const session = readThreadDetail(client, "live")!;
  expect(session.execution?.phase).toBe("terminal");
  expect(isThreadRunInFlight({ session, activeRun: undefined, pendingSend: false, dispatchingRun: false })).toBe(false);
  client.clear();
});

it("discovers pending files when an agent completes while the Thread stays live", async () => {
  const { client, view } = setup();
  const event = {
    id: "agent-end", type: "agent.completed", sessionId: "live", timestamp: "2026-09-09T00:00:00Z", runId: "run", status: "completed",
  };
  const artifactIndexStatus = { pending: 1, indexed: 0, failed: 0, overflow: 0, pendingRunIds: ["run"] };
  vi.mocked(getSession).mockResolvedValueOnce({ ...initial, events: [event], artifactIndexStatus } as RelaySession);
  await act(async () => sources[0].onmessage({ data: JSON.stringify(event) }));
  expect(readThreadDetail(client, "live").artifactIndexStatus).toEqual(artifactIndexStatus);
  view.unmount(); client.clear();
});

it.each(["completed", "failed", "cancelled"] as const)("revalidates linked Task state when a streamed round %s", async (status) => {
  const { client, view } = setup();
  const taskKey = ["task-record", "task"];
  const taskContextKey = ["relay", "tasks", "thread", "live"];
  client.setQueryData(taskKey, { id: "task", status: "running", linkedSessionIds: ["live"], sourceRoutineId: "automation" });
  client.setQueryData(taskContextKey, { tasks: [] });
  client.setQueryData(["task-runs", "automation", 25], { runs: [] });
  const event = { id: "end", type: "session.status", sessionId: "live", timestamp: "2026-09-09T00:00:00Z", status, phase: status };
  vi.mocked(getSession).mockResolvedValueOnce({ ...initial, status, execution: { phase: "terminal" }, events: [event] } as RelaySession);
  await act(async () => sources[0].onmessage({ data: JSON.stringify(event) }));
  expect(client.getQueryState(taskKey)?.isInvalidated).toBe(true);
  expect(client.getQueryState(taskContextKey)?.isInvalidated).toBe(true);
  expect(client.getQueryState(["task-runs", "automation", 25])?.isInvalidated).toBe(true);
  view.unmount(); client.clear();
});

it("retries when an in-flight snapshot predates the terminal event", async () => {
  const { client, view } = setup();
  const event = { id: "end", type: "session.completed", sessionId: "live", timestamp: "2026-09-09T00:00:00Z", outcome: "done" };
  let resolve!: (session: RelaySession) => void;
  vi.mocked(getSession).mockReset().mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce({ ...initial, status: "completed", execution: { phase: "terminal" }, events: [event] } as RelaySession);
  const { fetchSessionSnapshot } = await import("../src/lib/sessionSnapshotQuery");
  const earlier = fetchSessionSnapshot(client, "live");
  act(() => sources[0].onmessage({ data: JSON.stringify(event) }));
  await act(async () => { resolve(initial as RelaySession); await earlier; });
  expect(getSession).toHaveBeenCalledTimes(2);
  expect(readThreadDetail(client, "live").execution?.phase).toBe("terminal");
  view.unmount(); client.clear();
});

it("merges frames and batches once, tolerates malformed frames, and closes terminal streams", () => {
  const { client, view } = setup();
  const event = { id: "e1", type: "session.status", sessionId: "live", status: "waiting_for_human", phase: "feedback", timestamp: "2026-09-09T00:00:00Z" };
  act(() => {
    sources[0].onopen();
    sources[0].onmessage({ data: "" });
    sources[0].onmessage({ data: "{" });
    sources[0].listeners.get("batch")!({ data: "{" });
    sources[0].listeners.get("batch")!({ data: "" });
    sources[0].listeners.get("batch")!({ data: JSON.stringify({ events: [event, event, {}] }) });
    sources[0].onmessage({ data: JSON.stringify(event) });
  });
  expect(readThreadDetail(client, "live").events).toHaveLength(1);
  act(() => sources[0].listeners.get("done")!({ data: JSON.stringify({ status: "running" }) }));
  expect(sources[0].close).not.toHaveBeenCalled();
  act(() => sources[0].listeners.get("done")!({ data: JSON.stringify({ status: "completed" }) }));
  expect(sources[0].close).toHaveBeenCalled();
  act(() => sources[0].listeners.get("done")!({ data: "{" }));
  view.unmount(); client.clear();
});

it("does not reconnect revoked access and does not open disabled streams", async () => {
  const { client, view } = setup();
  vi.mocked(getSession).mockRejectedValue(new RelayApiError("Denied", 403));
  await act(async () => { sources[0].onerror(); sources[0].onerror(); });
  await act(() => vi.advanceTimersByTimeAsync(31_000));
  expect(sources).toHaveLength(1);
  view.unmount(); client.clear();
  const disabled = setup(false);
  expect(sources).toHaveLength(0);
  disabled.view.unmount(); disabled.client.clear();
});

it("drops an HTTP recovery response after switching sessions", async () => {
  const { client, view } = setup();
  let resolve!: (value: any) => void;
  vi.mocked(getSession).mockImplementation(() => new Promise(done => { resolve = done; }));
  act(() => sources[0].onerror());
  view.rerender({ id: "other" });
  await act(async () => resolve({ ...initial, status: "completed" }));
  expect(readThreadDetail(client, "live").status).toBe("running");
  view.unmount(); client.clear();
});

it("keeps backing off a stream that drops right after opening, and resets once one holds", async () => {
  const { client, view } = setup();
  vi.mocked(getSession).mockResolvedValue({ ...initial } as never);
  act(() => sources[0].onopen());
  await act(async () => sources[0].onerror());
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(sources).toHaveLength(2);
  act(() => sources[1].onopen());
  await act(async () => sources[1].onerror());
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(sources).toHaveLength(2);
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(sources).toHaveLength(3);
  act(() => sources[2].onopen());
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  await act(async () => sources[2].onerror());
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(sources).toHaveLength(4);
  view.unmount(); client.clear();
});

it("reports the stream connected from open until it errors, closes, or unmounts", async () => {
  const { client, view } = setup();
  vi.mocked(getSession).mockResolvedValue({ ...initial } as never);
  expect(isSessionStreamConnected()).toBe(false);
  act(() => sources[0].onopen());
  expect(isSessionStreamConnected()).toBe(true);
  await act(async () => sources[0].onerror());
  expect(isSessionStreamConnected()).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  act(() => sources[1].onopen());
  expect(isSessionStreamConnected()).toBe(true);
  act(() => sources[1].listeners.get("done")!({ data: JSON.stringify({ status: "completed" }) }));
  expect(isSessionStreamConnected()).toBe(false);
  act(() => sources[1].onopen());
  view.unmount();
  expect(isSessionStreamConnected()).toBe(false);
  client.clear();
});

it("commits buffered messages in arrival order before a closing stream is detached", () => {
  deferFrame.current = true;
  const { client, view } = setup();
  act(() => {
    for (const id of ["first", "second"]) {
      sources[0].onmessage({ data: JSON.stringify({
        id, type: "user.message", sessionId: "live", timestamp: "2026-09-09T00:00:00Z", text: id,
      }) });
    }
    sources[0].listeners.get("done")!({ data: JSON.stringify({ status: "completed" }) });
  });
  expect(readThreadDetail(client, "live").events.map(event => event.id)).toEqual(["first", "second"]);
  view.unmount();
  client.clear();
});

it("keeps text deltas out of the directory projection", () => {
  const { client, view } = setup();
  const directory = client.getQueryData(key);
  act(() => sources[0].onmessage({ data: JSON.stringify({
    id: "delta", type: "agent.output", sessionId: "live", runId: "run", agent: "claude",
    stream: "stdout", text: "new output", timestamp: "2026-12-17T00:00:00Z",
  }) }));
  expect(readThreadDetail(client, "live")?.events).toHaveLength(1);
  expect(client.getQueryData(key)).toBe(directory);
  view.unmount(); client.clear();
});

it("rehydrates a large backlog before resuming from the committed window", async () => {
  const { client, view } = setup();
  const snapshot = { ...initial, eventStart: 500, eventCount: 501,
    events: [{ id: "latest", type: "user.message", sessionId: "live", text: "hello" }] };
  vi.mocked(getSession).mockResolvedValueOnce(snapshot as unknown as RelaySession);
  await act(async () => sources[0].listeners.get("snapshot")!({ data: '{"version":501}' }));
  expect(sources[0].close).toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(sources[1].url).toContain("afterSequence=501&cursor=sequence&catchup=snapshot");
  view.unmount();
  client.clear();
});

it("reopens the tail even if snapshot catch-up stalls", async () => {
  const { client, view } = setup();
  vi.mocked(getSession).mockImplementationOnce(() => new Promise(() => {}));
  await act(async () => sources[0].listeners.get("snapshot")!({ data: '{"version":501}' }));
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(sources).toHaveLength(2);
  view.unmount();
  client.clear();
});

function frame(sequence: number) {
  return { lastEventId: `seq:${sequence}`, data: JSON.stringify({
    id: `event-${sequence}`, type: "user.message", sessionId: "live", text: String(sequence),
    timestamp: "2026-12-17T00:00:00Z",
  }) };
}

it.each([
  ["invalid JSON", { ...frame(1), data: "{" }],
  ["missing identity", { ...frame(1), data: "{}" }],
  ["another Thread", { ...frame(1), data: frame(1).data.replace("live", "other") }],
  ["invalid sequence", { ...frame(1), lastEventId: "seq:abc" }],
  ["unsafe sequence", { ...frame(1), lastEventId: "seq:9007199254740991" }],
  ["sequence gap", frame(2)],
  ["missing batch entries", { ...frame(1), data: frame(1).data.replace("user.message", "agent.output.batch") }],
  ["missing round manifest", { ...frame(1), data: frame(1).data.replace("user.message", "collaboration.round.started") }],
])("recovers from %s without advancing past the last contiguous frame", async (_, bad) => {
  deferFrame.current = true;
  const { client, view } = setup();
  vi.mocked(getSession).mockRejectedValueOnce(new Error("offline"));
  act(() => {
    sources[0].onmessage(frame(0));
    sources[0].onmessage(bad);
    sources[0].onmessage(frame(3));
  });
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(readThreadDetail(client, "live")?.events.map(event => event.id)).toEqual(["event-0"]);
  expect(sources[1].url).toContain("afterSequence=1&");
  view.unmount(); client.clear();
});

it("drops queued frames already covered by a newer compact window before paint", async () => {
  deferFrame.current = true;
  const { client, view } = setup();
  act(() => sources[0].onmessage(frame(0)));
  client.setQueryData(["thread-detail", "live"], { ...initial, eventStart: 50, events: [JSON.parse(frame(50).data)] });
  await act(() => vi.advanceTimersByTimeAsync(16));
  expect(readThreadDetail(client, "live")?.events.map(event => event.id)).toEqual(["event-50"]);
  view.unmount(); client.clear();
});

it("skips overlap in sequenced batches and resumes at the committed boundary", async () => {
  const { client, view } = setup();
  vi.mocked(getSession).mockRejectedValueOnce(new Error("offline"));
  act(() => {
    sources[0].onmessage(frame(0));
    const batch = { lastEventId: "seq:2", data: JSON.stringify({ events: [0, 1, 2].map(n => JSON.parse(frame(n).data)) }) };
    sources[0].listeners.get("batch")!(batch);
    sources[0].listeners.get("batch")!(batch);
    sources[0].listeners.get("done")!({ data: "{" });
  });
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(readThreadDetail(client, "live")?.events.map(event => event.id)).toEqual(["event-0", "event-1", "event-2"]);
  expect(sources[1].url).toContain("afterSequence=3&");
  view.unmount(); client.clear();
});

it("stops a sequenced batch at a repeated id in a new position", async () => {
  const { client, view } = setup();
  vi.mocked(getSession).mockRejectedValueOnce(new Error("offline"));
  const batch = { lastEventId: "seq:2", data: JSON.stringify({ events: [0, 0, 2].map(n => JSON.parse(frame(n).data)) }) };
  act(() => sources[0].listeners.get("batch")!(batch));
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(readThreadDetail(client, "live")?.events.map(event => event.id)).toEqual(["event-0"]);
  expect(sources[1].url).toContain("afterSequence=1&");
  view.unmount(); client.clear();
});

it("revalidates a terminal event arriving during a previous completion retry", async () => {
  const { client, view } = setup();
  const run = { id: "run-end", type: "agent.completed", sessionId: "live", runId: "r", status: "completed" };
  const end = { id: "end", type: "session.completed", sessionId: "live", outcome: "done" };
  let resolve!: (session: RelaySession) => void;
  vi.mocked(getSession).mockReset()
    .mockResolvedValueOnce(initial as RelaySession)
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce({ ...initial, events: [run, end], status: "completed", execution: { phase: "terminal" } } as RelaySession);
  await act(async () => sources[0].onmessage({ data: JSON.stringify(run) }));
  await act(async () => {
    sources[0].onmessage({ data: JSON.stringify(end) });
    resolve({ ...initial, events: [run] } as RelaySession);
  });
  expect(readThreadDetail(client, "live")?.execution?.phase).toBe("terminal");
  view.unmount(); client.clear();
});

it.each([2, 4])("resumes from a shorter log after rejection with a cached summary count of %i", async (summaryEventCount) => {
  const { client, view } = setup();
  act(() => {
    sources[0].onmessage(frame(0));
    sources[0].onmessage(frame(1));
  });
  client.setQueryData(key, [{ ...initial, summaryEventCount }]);
  vi.mocked(getSession).mockReset().mockResolvedValue({ ...initial, eventStart: 0, events: [JSON.parse(frame(0).data)] } as RelaySession);
  await act(async () => sources[0].onerror());
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(sources[1].url).toContain("afterSequence=2&");
  await act(async () => sources[1].listeners.get("rewind")!({ data: '{"reason":"cursor_reset","version":1,"nextSequence":0}' }));
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(sources[2].url).toContain("afterSequence=1&");
  expect(readThreadDetail(client, "live")?.events.map(event => event.id)).toEqual(["event-0"]);
  view.unmount(); client.clear();
});

it("keeps a newer detail installed during cursor recovery", async () => {
  const { client, view } = setup();
  act(() => sources[0].onmessage(frame(0)));
  vi.mocked(getSession).mockReset().mockRejectedValueOnce(new Error("offline"));
  await act(async () => sources[0].onerror());
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  let resolve!: (session: RelaySession) => void;
  vi.mocked(getSession).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  act(() => sources[1].listeners.get("rewind")!({ data: '{"reason":"cursor_reset","version":0,"nextSequence":0}' }));
  const events = [0, 1].map(n => JSON.parse(frame(n).data));
  client.setQueryData(["thread-detail", "live"], { ...initial, events });
  await act(async () => resolve({ ...initial, eventStart: 0 } as RelaySession));
  expect(readThreadDetail(client, "live")?.events).toEqual(events);
  view.unmount(); client.clear();
});

it("rejects a batch that would begin before sequence zero", async () => {
  const { client, view } = setup();
  vi.mocked(getSession).mockRejectedValueOnce(new Error("offline"));
  const batch = { lastEventId: "seq:0", data: JSON.stringify({ events: [0, 1].map(n => JSON.parse(frame(n).data)) }) };
  act(() => sources[0].listeners.get("batch")!(batch));
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(readThreadDetail(client, "live")?.events).toEqual([]);
  expect(sources[1].url).toContain("afterSequence=0&");
  view.unmount(); client.clear();
});

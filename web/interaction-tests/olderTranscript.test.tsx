import { threadHistoryKey } from "../src/lib/threadDetailQuery";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { useOlderTranscript } from "../src/hooks/useOlderTranscript";
import { readOlderTranscript } from "../src/api-client/sessions";
import { SESSIONS_QUERY_KEY } from "../src/lib/sessionPollMerge";
import type { RelaySession } from "../src/types";

vi.mock("../src/api-client/sessions", () => ({ readOlderTranscript: vi.fn() }));

it("keeps each Thread's earlier page pending when navigating back during another load", async () => {
  type Page = Awaited<ReturnType<typeof readOlderTranscript>>;
  const first = Promise.withResolvers<Page>();
  const second = Promise.withResolvers<Page>();
  vi.mocked(readOlderTranscript).mockImplementation((id) => id === "a" ? first.promise : second.promise);
  const client = new QueryClient();
  client.setQueryData(SESSIONS_QUERY_KEY, ["a", "b"].map(id => ({ id, eventStart: 1, events: [] })));
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(({ id }) => useOlderTranscript(id, 1), { initialProps: { id: "a" }, wrapper });
  const anchorA = vi.fn();
  const anchorB = vi.fn();
  let loadA!: Promise<void>;
  let loadB!: Promise<void>;
  act(() => { loadA = hook.result.current.load(anchorA); });
  hook.rerender({ id: "b" });
  expect(hook.result.current.pending).toBe(false);
  act(() => { loadB = hook.result.current.load(anchorB); });
  hook.rerender({ id: "a" });
  expect(hook.result.current.pending).toBe(true);
  const duplicate = vi.fn();
  act(() => { void hook.result.current.load(duplicate); });

  await act(async () => {
    second.resolve({ eventStart: 0, events: [] } as Page);
    await loadB;
  });
  expect(hook.result.current.pending).toBe(true);
  expect(anchorB).not.toHaveBeenCalled();
  await act(async () => {
    first.resolve({ eventStart: 0, events: [] } as Page);
    await loadA;
  });
  expect(hook.result.current.pending).toBe(false);
  expect(anchorA).toHaveBeenCalledOnce();
  expect(duplicate).not.toHaveBeenCalled();
  expect(readOlderTranscript).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(threadHistoryKey("a"))).toEqual({ eventStart: 0, events: [] });
  expect(client.getQueryData<RelaySession[]>(SESSIONS_QUERY_KEY)?.[0].eventStart).toBe(1);
});

it("ignores an older page cursor once a refresh includes the entire Thread", async () => {
  const client = new QueryClient();
  client.setQueryData(SESSIONS_QUERY_KEY, [{ id: "fresh", eventStart: 0, events: [] }]);
  client.setQueryData(threadHistoryKey("fresh"), { eventStart: 2, events: [] });
  vi.mocked(readOlderTranscript).mockReset();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useOlderTranscript("fresh", 0), { wrapper });
  expect(hook.result.current.eventStart).toBe(0);
  await act(async () => { await hook.result.current.load(() => {}); });
  expect(readOlderTranscript).not.toHaveBeenCalled();
  hook.unmount(); client.clear();
});

it("stops after two automatic history pages and still accepts an explicit load", async () => {
  const client = new QueryClient();
  client.setQueryData(SESSIONS_QUERY_KEY, [{ id: "large", eventStart: 100, events: [] }]);
  vi.mocked(readOlderTranscript).mockReset().mockImplementation(async (_, before) => ({
    eventStart: before - 1, eventCount: before, events: [],
  }));
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useOlderTranscript("large", 100), { wrapper });
  for (let attempt = 0; attempt < 4; attempt++) {
    await act(async () => { await hook.result.current.load(() => {}, true); });
  }
  expect(readOlderTranscript).toHaveBeenCalledTimes(2);
  expect(hook.result.current.canLoadAutomatically).toBe(false);
  await act(async () => { await hook.result.current.load(() => {}); });
  expect(readOlderTranscript).toHaveBeenCalledTimes(3);
  expect(hook.result.current.eventStart).toBe(97);
  expect(hook.result.current.canLoadAutomatically).toBe(true);
  client.clear();
});

it("uses consecutive cached pages before offering a network read and preserves the automatic read budget", async () => {
  const client = new QueryClient();
  client.setQueryData(SESSIONS_QUERY_KEY, [{ id: "cached", eventStart: 3, events: [] }]);
  for (const before of [3, 2]) {
    client.setQueryData(["transcript-history", "cached", before], {
      eventStart: before - 1, eventCount: before, events: [{ id: String(before - 1) }],
    });
  }
  client.setQueryData(["transcript-history", "other", 1], { eventStart: 0, eventCount: 1, events: [] });
  vi.mocked(readOlderTranscript).mockReset();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useOlderTranscript("cached", 3), { wrapper });
  const hold = vi.fn();
  for (const before of [3, 2]) {
    expect(hook.result.current.eventStart).toBe(before);
    expect(hook.result.current.hasCachedPage).toBe(true);
    await act(async () => { await hook.result.current.load(hold, true); });
  }
  expect(hook.result.current.hasCachedPage).toBe(false);
  expect(hook.result.current.canLoadAutomatically).toBe(true);
  expect(hold).toHaveBeenCalledTimes(2);
  expect(readOlderTranscript).not.toHaveBeenCalled();
  expect(client.getQueryData(threadHistoryKey("cached"))).toEqual({
    eventStart: 1, events: [{ id: "1" }, { id: "2" }],
  });
  hook.unmount(); client.clear();
});

it("treats stale and invalidated history pages as cache misses", async () => {
  const client = new QueryClient();
  const key = ["transcript-history", "expired", 1];
  const page = { eventStart: 0, eventCount: 1, events: [{ id: "0" }] };
  client.setQueryData(key, page, { updatedAt: Date.now() - 86_400_000 });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useOlderTranscript("expired", 1), { wrapper });
  expect(hook.result.current.hasCachedPage).toBe(false);
  client.setQueryData(key, page, { updatedAt: Date.now() - 23 * 60 * 60_000 });
  hook.rerender();
  expect(hook.result.current.hasCachedPage).toBe(true);
  await client.invalidateQueries({ queryKey: key });
  hook.rerender();
  expect(hook.result.current.hasCachedPage).toBe(false);
  hook.unmount(); client.clear();
});

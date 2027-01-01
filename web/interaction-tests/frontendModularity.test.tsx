import * as queryHooks from "@tanstack/react-query";
import { useUpdateTaskMutation } from "../src/hooks/mutations/useTaskMutations";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import * as api from "../src/api";
import { useNotifications } from "../src/hooks/useNotifications";
import { useThreadDetail, useThreadHistory } from "../src/hooks/useThreadDetail";
import { threadDetailKey, threadHistoryKey, THREAD_DETAIL_GC_MS, threadDirectoryRecord } from "../src/lib/threadDetailQuery";
import type { RelaySession } from "../src/types";

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return { ...actual, useMutation: vi.fn(actual.useMutation) };
});

vi.mock("../src/hooks/useAuthSession", () => ({ useAuthSession: () => ({ user: { id: "account" } }) }));
vi.mock("../src/hooks/useMutationError", () => ({ useMutationError: () => ({ reportMutationError: vi.fn() }) }));

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}

it("keeps notification props stable across unrelated streamed renders and still updates its badge", async () => {
  localStorage.clear();
  vi.spyOn(api, "getUnreadNotificationCount").mockResolvedValue({ unreadCount: 2 });
  const { client, wrapper } = setup();
  const onOpen = vi.fn();
  const hook = renderHook(() => useNotifications({ enabled: true, onOpen }), { wrapper });
  await waitFor(() => expect(hook.result.current.unreadCount).toBe(2));
  const controller = hook.result.current;
  hook.rerender();
  expect(hook.result.current).toBe(controller);
  act(() => client.setQueryData(["relay", "notifications", "account", "count"], { unreadCount: 3 }));
  await waitFor(() => expect(hook.result.current.unreadCount).toBe(3));
  expect(hook.result.current.open).toBe(controller.open);
  hook.unmount(); client.clear();
});

it("releases inactive Thread detail and older pages even while the directory remains mounted", async () => {
  vi.useFakeTimers();
  const { client, wrapper } = setup();
  const hook = renderHook(() => ({ detail: useThreadDetail("a", undefined), history: useThreadHistory("a") }), { wrapper });
  act(() => {
    client.setQueryData(threadDetailKey("a"), { id: "a", events: [] } as unknown as RelaySession);
    client.setQueryData(threadHistoryKey("a"), { eventStart: 0, events: [{ id: "old" }] });
    client.setQueryData(["relay", "sessions"], [{ id: "a", events: [] }]);
  });
  hook.unmount();
  const directory = renderHook(() => queryHooks.useQuery({ queryKey: ["relay", "sessions"], enabled: false }), { wrapper });
  expect(THREAD_DETAIL_GC_MS).toBe(86_400_000);
  await act(() => vi.advanceTimersByTimeAsync(THREAD_DETAIL_GC_MS - 1));
  expect(client.getQueryData(threadDetailKey("a"))).toBeDefined();
  expect(client.getQueryData(threadHistoryKey("a"))).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(2));
  expect(client.getQueryData(threadDetailKey("a"))).toBeUndefined();
  expect(client.getQueryData(threadHistoryKey("a"))).toBeUndefined();
  expect(client.getQueryData(["relay", "sessions"])).toBeDefined();
  directory.unmount();
  client.clear();
});


it("initializes only the mutation requested by an action consumer", () => {
  const useMutation = vi.mocked(queryHooks.useMutation);
  useMutation.mockClear();
  const { client, wrapper } = setup();
  const hook = renderHook(() => useUpdateTaskMutation(), { wrapper });
  expect(useMutation).toHaveBeenCalledTimes(1);
  hook.unmount(); client.clear();
});


it("keeps full run results, queues and history out of a directory record", () => {
  const record = threadDirectoryRecord({
    id: "a", taskGoal: "goal", status: "running", phase: "codex", createdAt: "2026-12-17", updatedAt: "2026-12-17",
    events: [{ id: "output" }], agentRuns: [{ id: "run", status: "completed", agentLog: "large output" }], artifacts: [{ id: "file" }],
    workflowRuns: [{ id: "workflow", steps: [{ output: "large result" }] }], messageQueue: { messages: [{ text: "queued" }] },
    collaborationRounds: [{ roundId: "round" }], permissionDecisions: [{ id: "decision" }],
  } as unknown as RelaySession);
  expect(record.events).toEqual([]);
  expect(record.agentRuns).toEqual([]);
  expect(record.artifacts).toEqual([]);
  expect(record.collaborationRounds).toEqual([]);
  expect(record.workflowRuns).toBeUndefined();
  expect(record.messageQueue).toBeUndefined();
  expect(record.permissionDecisions).toBeUndefined();
  expect(record.hasCompletedRun).toBe(true);
});

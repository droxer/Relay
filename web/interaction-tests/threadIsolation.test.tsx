import { useRef, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useComposer, threadDraftKey } from "../src/hooks/useComposer";
import type { ComposerHandle } from "../src/components/composer/Composer";
import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { TFunction } from "i18next";
import { setup } from "./threadDispatchSetup";
import { RelayApiError } from "../src/api-client/client";
import { useThreadDispatch } from "../src/hooks/useThreadDispatch";
import { useThreadTranscript } from "../src/hooks/useThreadTranscript";
import { useComposerTargetStore } from "../src/lib/composerTargetStore";
import { useHandoffStore } from "../src/lib/handoffStore";
import { useRelayStore } from "../src/lib/store";
import { useThreadSendStore, threadSendKey } from "../src/lib/threadSendStore";
import type { RelaySession } from "../src/types";

it.each([false, true])("a Lead discussion sends the role default unless an Agent is named (named=%s)", async (named) => {
  const { deps, accept, dispatch, session } = setup(true);
  useRelayStore.getState().openSession(session.id);
  useComposerTargetStore.getState().pickRoom();
  deps.projectLeadDiscussion = true;
  deps.threadMentionCandidates = [{ id: "agent-1", displayName: "Codex", eligible: true }];
  if (named && deps.composerRef.current) {
    deps.composerRef.current.getText = () => "@Codex check your previous plan";
  }
  const { result } = renderHook(() => useThreadDispatch(deps));
  let sending!: Promise<boolean>;
  act(() => { sending = result.current.sendMessage(); });
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session.id }));
  expect(dispatch.mock.calls[0][0].input.addressAgentIds).toEqual(named ? ["agent-1"] : undefined);
  await act(async () => { accept(session); await sending; });
});

it("late A response preserves the newer selection B", async () => {
  const { deps, accept, session } = setup(true);
  useRelayStore.getState().openSession(session.id);
  const { result, rerender } = renderHook((props) => useThreadDispatch(props), { initialProps: deps });
  let sending!: Promise<boolean>;
  act(() => { sending = result.current.sendMessage(); });
  const other = { ...session, id: "thread-B" };
  act(() => {
    useRelayStore.getState().openSession(other.id);
  });
  rerender({ ...deps, activeSession: other });
  await act(async () => { accept({ ...session, status: "running" }); await sending; });
  expect(useRelayStore.getState().activeSessionId).toBe(other.id);
  expect(deps.syncThreadUrl).toHaveBeenCalledTimes(1);
});

it("A send does not echo or mark idle B running, and survives returning to A", () => {
  setup(true);
  const a = { id: "thread-A", taskGoal: "A goal", createdAt: "2026-11-09", events: [] } as unknown as RelaySession;
  const b = { ...a, id: "thread-B", taskGoal: "B goal" };
  useThreadSendStore.getState().beginSend(threadSendKey("alice", a.id), { id: "A-msg", text: "only A" });
  const t = ((key: string) => key) as TFunction;
  const { result, rerender } = renderHook(({ session }) => useThreadTranscript(session, [], true, t), { wrapper: ThreadCache, initialProps: { session: a } });
  expect(result.current.pendingUserMessage?.text).toBe("only A");
  rerender({ session: b });
  expect(result.current.pendingUserMessage).toBeNull();
  expect(result.current.threadRunning).toBe(false);
  rerender({ session: a });
  expect(result.current.pendingUserMessage?.text).toBe("only A");
  expect(result.current.threadRunning).toBe(true);
});

it.each([false, true])("new Thread result follows only its own draft (leave=%s)", async (leave) => {
  const { deps, accept, session } = setup();
  const { result } = renderHook(() => useThreadDispatch(deps));
  let sending!: Promise<boolean>;
  act(() => { sending = result.current.sendMessage(); });
  if (leave) act(() => useRelayStore.getState().startComposing());
  await act(async () => { accept(session); await sending; });
  expect(useRelayStore.getState().activeSessionId).toBe(leave ? null : session.id);
  expect(deps.syncThreadUrl).toHaveBeenCalledTimes(leave ? 1 : 2);
  expect(useThreadSendStore.getState().operations[threadSendKey("alice", session.id)]?.dispatching).toBe(false);
});

it("a late rejection leaves B's composer and concurrent send untouched", async () => {
  const { deps, reject, session } = setup(true);
  useRelayStore.getState().openSession(session.id);
  const { result, rerender } = renderHook((props) => useThreadDispatch(props), { initialProps: deps });
  let sending!: Promise<boolean>;
  act(() => { sending = result.current.sendMessage(); });
  const other = { ...session, id: "B" };
  act(() => useRelayStore.getState().openSession(other.id));
  rerender({ ...deps, activeSession: other });
  const key = threadSendKey("alice", other.id);
  act(() => { useThreadSendStore.getState().beginSend(key, { id: "B-message", text: "B" }); });
  await act(async () => { reject(new RelayApiError("Computer unavailable", 409, "node_offline")); await sending; });
  expect(deps.composerRef.current?.setText).not.toHaveBeenCalled();
  expect(useThreadSendStore.getState().operations[key]).toMatchObject({ dispatching: true, pendingUserMessage: { text: "B" } });
  expect(useRelayStore.getState().activeSessionId).toBe(other.id);
});

it("the same text in an earlier turn does not suppress the new pending turn", () => {
  setup(true);
  const session = { id: "A", taskGoal: "repeat", createdAt: "2026-11-09", events: [] } as unknown as RelaySession;
  const key = threadSendKey("alice", session.id);
  useThreadSendStore.getState().beginSend(key, { id: "new-event", text: "repeat" });
  const t = ((key: string) => key) as TFunction;
  const { result, rerender } = renderHook(({ session }) => useThreadTranscript(session, [], true, t), { wrapper: ThreadCache, initialProps: { session } });
  expect(result.current.displayMessages.filter(m => m.kind === "user")).toHaveLength(2);
  rerender({ session: { ...session, events: [{ id: "new-event", type: "user.message", text: "repeat", timestamp: session.createdAt }] } as RelaySession });
  expect(result.current.pendingUserMessage).toBeNull();
  expect(result.current.displayMessages.filter(m => m.kind === "user")).toHaveLength(2);
});

it("Stop still cancels A after navigation and its response cannot reopen A", async () => {
  const { deps, accept, cancel, session } = setup(true);
  useRelayStore.getState().openSession(session.id);
  const { result } = renderHook(() => useThreadDispatch(deps));
  let sending!: Promise<boolean>;
  act(() => { sending = result.current.sendMessage(); });
  await act(async () => { await result.current.cancelActiveRun(); });
  act(() => useRelayStore.getState().openSession("B"));
  await act(async () => { accept({ ...session, messageRunRequestId: "sent-run" }); await sending; });
  expect(cancel).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: session.id, expectedRunRequestId: "sent-run",
  }));
  expect(useRelayStore.getState().activeSessionId).toBe("B");
  expect(deps.syncThreadUrl).toHaveBeenCalledTimes(1);
});

it.each(["retry", "handoff"] as const)("late %s preserves the newly selected Thread", async (kind) => {
  const { deps, accept, dispatch, session } = setup(true);
  deps.effectiveSelectableLogicalAgents = deps.composerLogicalAgents!;
  deps.requestThreadRecoveryMutation = { mutateAsync: dispatch } as typeof deps.requestThreadRecoveryMutation;
  useRelayStore.getState().openSession(session.id);
  useHandoffStore.setState({ agentId: "agent-1", open: true, note: "original" });
  const { result } = renderHook(() => useThreadDispatch(deps));
  let sending!: Promise<void>;
  act(() => { sending = kind === "retry" ? result.current.retryAgentMessage("codex", "agent-1") : result.current.sendHandoff(); });
  act(() => { useRelayStore.getState().openSession("B"); useHandoffStore.setState({ note: "B draft" }); });
  await act(async () => { accept(session); await sending; });
  expect(useRelayStore.getState().activeSessionId).toBe("B");
  expect(useHandoffStore.getState().note).toBe("B draft");
  expect(deps.syncThreadUrl).not.toHaveBeenCalled();
});

it("browser navigation away and back invalidates late navigation effects", async () => {
  const { deps, accept, session } = setup(true);
  window.history.replaceState({}, "", "/threads/thread-1");
  useRelayStore.getState().openSession(session.id);
  const { result } = renderHook(() => useThreadDispatch(deps));
  let sending!: Promise<boolean>;
  act(() => { sending = result.current.sendMessage(); });
  act(() => {
    window.history.pushState({}, "", "/settings");
    window.dispatchEvent(new PopStateEvent("popstate"));
    window.history.replaceState({}, "", "/threads/thread-1");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await act(async () => { accept(session); await sending; });
  expect(deps.syncThreadUrl).toHaveBeenCalledTimes(1);
});

it("A completing during B's real send leaves B dispatching", async () => {
  const { deps, accept, session } = setup(true);
  let acceptB!: (session: RelaySession) => void;
  const responseB = new Promise<RelaySession>(resolve => { acceptB = resolve; });
  const other = { ...session, id: "B" };
  useRelayStore.getState().openSession(session.id);
  const { result, rerender } = renderHook((props) => useThreadDispatch(props), { initialProps: deps });
  let sendingA!: Promise<boolean>;
  let sendingB!: Promise<boolean>;
  act(() => { sendingA = result.current.sendMessage(); });
  act(() => useRelayStore.getState().openSession(other.id));
  rerender({ ...deps, activeSession: other, submitThreadMessageMutation: { mutateAsync: () => responseB } as typeof deps.submitThreadMessageMutation });
  act(() => { sendingB = result.current.sendMessage(); });
  await act(async () => { accept(session); await sendingA; });
  expect(useThreadSendStore.getState().operations[threadSendKey("alice", other.id)]?.dispatching).toBe(true);
  expect(useRelayStore.getState().activeSessionId).toBe(other.id);
  await act(async () => { acceptB(other); await sendingB; });
  expect(useThreadSendStore.getState().operations[threadSendKey("alice", other.id)]?.dispatching).toBe(false);
});

it("the first send from an empty list keeps one draft identity and rejects a duplicate submit", async () => {
  const { deps, accept, dispatch, session } = setup();
  useRelayStore.setState({ composingNew: false });
  deps.syncThreadUrl = (id) => useRelayStore.getState().setComposingNew(id === null);
  const { result } = renderHook(() => useThreadDispatch(deps));
  let first!: Promise<boolean>;
  act(() => { first = result.current.sendMessage(); });
  const key = threadSendKey("alice", undefined, useRelayStore.getState().threadDraftId);
  expect(useThreadSendStore.getState().operations[key]?.pendingUserMessage?.text).toBe("do work");
  expect(result.current.messageRetry).toBeNull();
  let duplicate!: boolean;
  await act(async () => { duplicate = await result.current.sendMessage(); });
  expect(duplicate).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => { accept(session); await first; });
});


it.each([false, true])("restores a rejected send to A's draft after leaving (returnBeforeFailure=%s)", async (returnBeforeFailure) => {
  sessionStorage.clear();
  const { deps, reject, session } = setup(true);
  useRelayStore.getState().openSession(session.id);
  const other = { ...session, id: "B" };
  const hook = renderHook(({ activeSession }) => {
    const composer = useComposer(threadDraftKey({ username: "alice" }, activeSession.id));
    const composerRef = useRef<ComposerHandle | null>(null);
    composerRef.current = {
      getText: () => composer.composerText,
      setText: text => composer.setComposerText(text),
      clear: () => composer.setComposerText(""), removeAttachments: () => {}, focus: () => {}, send: async () => false,
    };
    return { composer, dispatch: useThreadDispatch({ ...deps, activeSession, composerRef }) };
  }, { initialProps: { activeSession: session } });
  act(() => hook.result.current.composer.setComposerText("keep this message"));
  let sending!: Promise<boolean>;
  act(() => { sending = hook.result.current.dispatch.sendMessage(); });
  act(() => useRelayStore.getState().openSession(other.id));
  hook.rerender({ activeSession: other });
  act(() => hook.result.current.composer.setComposerText("B's draft"));
  if (returnBeforeFailure) {
    act(() => useRelayStore.getState().openSession(session.id));
    hook.rerender({ activeSession: session });
    act(() => hook.result.current.composer.setComposerText("A's newer draft"));
  }
  await act(async () => { reject(new RelayApiError("Computer unavailable", 409, "node_offline")); await sending; });
  if (!returnBeforeFailure) {
    expect(hook.result.current.composer.composerText).toBe("B's draft");
    act(() => useRelayStore.getState().openSession(session.id));
    hook.rerender({ activeSession: session });
  }
  expect(hook.result.current.composer.composerText).toBe(returnBeforeFailure
    ? "keep this message\n\nA's newer draft"
    : "keep this message");
});

it.each([false, true])("replays the original request after reload when its receipt was lost (existing=%s)", async (existing) => {
  sessionStorage.clear();
  const first = setup(existing);
  if (existing) useRelayStore.getState().openSession(first.session.id);
  const initial = renderHook(() => useThreadDispatch(first.deps));
  let sent!: Promise<boolean>;
  act(() => { sent = initial.result.current.sendMessage(undefined, "accomplish", { attachmentIds: ["image-1"] }); });
  const originalRequest = first.dispatch.mock.calls[0][0];
  initial.unmount();

  const second = setup(existing);
  if (existing) useRelayStore.getState().openSession(second.session.id);
  second.deps.composerLogicalAgents = [];
  const reloaded = renderHook(() => useThreadDispatch(second.deps));
  expect(reloaded.result.current.messageRetry?.text).toBe("do work");
  act(() => { sent = reloaded.result.current.messageRetry!.retry(); });
  expect(second.dispatch.mock.calls[0][0]).toEqual(originalRequest);
  await act(async () => { second.accept(second.session); expect(await sent).toBe(true); });
  expect(reloaded.result.current.messageRetry).toBeNull();

  // The old page's abandoned request settling cannot restore a cleared delivery.
  await act(async () => { first.reject(new TypeError("Connection closed")); });
});

it("scopes the saved request to its Account and Thread", async () => {
  sessionStorage.clear();
  const { deps, reject, session } = setup(true);
  const otherThread = { ...session, id: "thread-2" };
  useRelayStore.getState().openSession(session.id);
  const hook = renderHook((props) => useThreadDispatch(props), { initialProps: deps });
  let sent!: Promise<boolean>;
  act(() => { sent = hook.result.current.sendMessage(); });
  await act(async () => {
    reject(new TypeError("Connection closed"));
    expect(await sent).toBe(false);
  });

  hook.rerender({ ...deps, activeSession: otherThread });
  expect(hook.result.current.messageRetry).toBeNull();
  hook.rerender({ ...deps, selectedUser: "bob" });
  expect(hook.result.current.messageRetry).toBeNull();
  hook.rerender(deps);
  expect(hook.result.current.messageRetry?.text).toBe("do work");
  act(() => hook.result.current.messageRetry?.dismiss());
});

it("assigns a new ID to the same text deliberately sent after recovery", async () => {
  sessionStorage.clear();
  const { deps, reject, session, dispatch } = setup(true);
  useRelayStore.getState().openSession(session.id);
  const { result } = renderHook(() => useThreadDispatch(deps));
  let sent!: Promise<boolean>;
  act(() => { sent = result.current.sendMessage(); });
  await act(async () => {
    reject(new TypeError("Connection closed"));
    expect(await sent).toBe(false);
  });
  dispatch.mockResolvedValue(session);
  await act(async () => { expect(await result.current.messageRetry!.retry()).toBe(true); });
  await act(async () => { expect(await result.current.sendMessage()).toBe(true); });

  const [first, replay, next] = dispatch.mock.calls.map(([request]) => request.input.userMessageId);
  expect(replay).toBe(first);
  expect(next).not.toBe(first);
});

it("hides the retry slip during a normal in-flight send and clears it when a manual retry is definitely rejected", async () => {
  sessionStorage.clear();
  const { deps, reject, session, dispatch } = setup(true);
  useRelayStore.getState().openSession(session.id);
  const { result } = renderHook(() => useThreadDispatch(deps));

  let firstSend!: Promise<boolean>;
  act(() => { firstSend = result.current.sendMessage(); });
  // Initial in-flight send must not flash the unconfirmed retry slip.
  expect(result.current.messageRetry).toBeNull();
  // Mirror the real composer, which clears its text when dispatch begins.
  deps.composerRef.current = { ...deps.composerRef.current!, getText: () => "" };

  await act(async () => {
    reject(new RelayApiError("Computer temporarily unavailable", 409, "node_not_accepting_commands"));
    expect(await firstSend).toBe(false);
  });
  expect(result.current.messageRetry).toMatchObject({ text: "do work", busy: false });

  let rejectRetry!: (error: unknown) => void;
  dispatch.mockImplementationOnce(() => new Promise((_resolve, rejectFn) => { rejectRetry = rejectFn; }));
  let retrySend!: Promise<boolean>;
  act(() => { retrySend = result.current.messageRetry!.retry(); });
  // Manual retry keeps the slip visible in its busy state.
  expect(result.current.messageRetry).toMatchObject({ text: "do work", busy: true });

  await act(async () => {
    rejectRetry(new RelayApiError("Forbidden", 403, "forbidden"));
    expect(await retrySend).toBe(false);
  });
  expect(result.current.messageRetry).toBeNull();
  expect(deps.composerRef.current?.setText).toHaveBeenCalledWith("do work");
});

it("keeps a possibly delivered message after a manual retry is rejected following reload", async () => {
  sessionStorage.clear();
  const first = setup(true);
  useRelayStore.getState().openSession(first.session.id);
  const initial = renderHook(() => useThreadDispatch(first.deps));
  await act(async () => {
    const sent = initial.result.current.sendMessage();
    first.reject(new TypeError("Response lost"));
    expect(await sent).toBe(false);
  });
  initial.unmount();

  const second = setup(true);
  useRelayStore.getState().openSession(second.session.id);
  const reloaded = renderHook(() => useThreadDispatch(second.deps));
  await act(async () => {
    const sent = reloaded.result.current.messageRetry!.retry();
    second.reject(new RelayApiError("Forbidden", 403, "forbidden"));
    expect(await sent).toBe(false);
  });
  expect(reloaded.result.current.messageRetry?.text).toBe("do work");
  expect(second.dispatch.mock.calls[0][0]).toEqual(first.dispatch.mock.calls[0][0]);
  expect(second.deps.composerRef.current?.setText).not.toHaveBeenCalled();
});

it("clears the new-thread draft from storage synchronously even if the composer unmounts in the same batch", () => {
  sessionStorage.clear();
  const key = threadDraftKey({ username: "alice" }, undefined);
  const first = renderHook(() => useComposer(key));
  act(() => first.result.current.setComposerText("first thread message"));
  expect(first.result.current.composerText).toBe("first thread message");

  act(() => {
    first.result.current.setComposerText("");
    first.unmount();
  });

  const nextNewThread = renderHook(() => useComposer(key));
  expect(nextNewThread.result.current.composerText).toBe("");
});

it("syncs the created normal thread URL with its computer identity so workspace routing does not redirect", async () => {
  sessionStorage.clear();
  const { deps, accept, session } = setup(false);
  deps.runtimeNodes = [{ id: "node-1", userId: "alice", workspaceId: "ws-1" }];
  const { result } = renderHook(() => useThreadDispatch(deps));

  let sent!: Promise<boolean>;
  act(() => { sent = result.current.sendMessage(); });
  await act(async () => {
    accept({ ...session, daemonNodeId: "node-1" });
    expect(await sent).toBe(true);
  });

  expect(deps.syncThreadUrl).toHaveBeenLastCalledWith(session.id, true, undefined, undefined, "device:alice:ws-1");
});

function ThreadCache({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

it("reports a definite rejection without asking the sender to check delivery", async () => {
  sessionStorage.clear();
  const { deps, reject } = setup(true);
  const { result } = renderHook(() => useThreadDispatch(deps));
  const error = new RelayApiError("Invalid request", 400);
  await act(async () => {
    const sent = result.current.sendMessage();
    reject(error);
    expect(await sent).toBe(false);
  });
  expect(deps.reportMutationError).toHaveBeenCalledWith("Failed to send message", error, "errors.message_rejected");
  expect(result.current.messageRetry).toBeNull();
});

it("retires a retry when the matching user event arrives after the delivery check", async () => {
  sessionStorage.clear();
  const { deps, reject, session, dispatch } = setup(true);
  const removed: string[] = [];
  deps.composerRef.current!.removeAttachments = ids => removed.push(...ids);
  const view = renderHook(props => useThreadDispatch(props), { initialProps: deps });
  await act(async () => {
    const sent = view.result.current.sendMessage(undefined, "accomplish", { attachmentIds: ["sent-image"] });
    reject(new TypeError("Response lost"));
    await sent;
  });
  expect(deps.reportMutationError).not.toHaveBeenCalled();
  const showEvent = (id: string) => view.rerender({ ...deps, activeSession: {
    ...session, events: [{ id, type: "user.message", text: "do work", timestamp: session.createdAt }],
  } as RelaySession });
  showEvent("earlier");
  expect(removed).toEqual([]);
  expect(view.result.current.messageRetry?.text).toBe("do work");
  showEvent(dispatch.mock.calls[0][0].input.userMessageId);
  expect(removed).toEqual(["sent-image"]);
  expect(view.result.current.messageRetry).toBeNull();
  expect(dispatch).toHaveBeenCalledTimes(1);
});

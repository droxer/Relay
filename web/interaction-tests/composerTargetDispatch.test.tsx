import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useThreadDispatch } from "../src/hooks/useThreadDispatch";
import { useComposerTargetStore } from "../src/lib/composerTargetStore";
import { useRelayStore } from "../src/lib/store";
import { setup } from "./threadDispatchSetup";

it.each(["agent-1", "agent-2"])("sends a continued direct Thread to the footer's selected Agent %s", async agentId => {
  const { deps, dispatch, accept, session } = setup(true);
  deps.composerLogicalAgents = deps.composerLogicalAgents.flatMap(agent => [agent, { ...agent, id: "agent-2" }]);
  deps.threadMentionCandidates = deps.composerLogicalAgents.map(agent => ({ id: agent.id, displayName: agent.id, eligible: true }));
  useRelayStore.getState().openSession(session.id);
  const { result } = renderHook(() => useThreadDispatch(deps));
  act(() => useComposerTargetStore.setState({ activeLogicalAgentId: agentId }));
  await act(async () => {
    const sending = result.current.sendMessage();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: session.id,
      input: expect.objectContaining({ text: "do work", addressAgentIds: [agentId] }),
    }));
    accept(session);
    expect(await sending).toBe(true);
  });
});

it.each(["delegate", "handoff"] as const)("routes a %s to the intended participant only", async kind => {
  const { deps, dispatch, accept, session } = setup(true);
  session.agentRuns = [{ logicalAgentId: "agent-1" }] as never;
  deps.composerRef.current!.getText = () => "@Ben check the patch";
  deps.threadMentionCandidates = [{ id: "agent-1", displayName: "Ada", eligible: true }, { id: "agent-2", displayName: "Ben", eligible: true }];
  deps.effectiveSelectableLogicalAgents = [{ ...deps.composerLogicalAgents[0]!, id: "agent-2" }];
  deps.requestThreadRecoveryMutation = { mutateAsync: dispatch } as never;
  useRelayStore.getState().openSession(session.id);
  const { result } = renderHook(() => useThreadDispatch(deps));
  await act(async () => {
    const sending = result.current.sendMessage(undefined, undefined, {
      mentionAction: { kind, targetId: "agent-2", requesterId: "agent-1", sessionId: session.id },
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: session.id,
      input: expect.objectContaining(kind === "delegate"
        ? { text: "check the patch", delegateAgentId: "agent-2", addressAgentIds: ["agent-1"] }
        : { kind, note: "check the patch", targetAgentId: "agent-2", idempotencyKey: expect.any(String) }),
    }));
    accept(session);
    expect(await sending).toBe(true);
  });
});

it.each([
  { kind: "delegate" as const, draft: "/delegate @Ben check the patch" },
  { kind: "delegate" as const, draft: "@Ben /delegate $team/review check the patch" },
  { kind: "handoff" as const, draft: "/handoff @Ben check the patch" },
  { kind: "handoff" as const, draft: "@Ben /handoff" },
])("routes slash command $draft directly without requiring mentionAction", async ({ kind, draft }) => {
  const { deps, dispatch, accept, session } = setup(true);
  session.agentRuns = [{ logicalAgentId: "agent-1" }] as never;
  deps.composerRef.current!.getText = () => draft;
  deps.threadMentionCandidates = [{ id: "agent-1", displayName: "Ada", eligible: true }, { id: "agent-2", displayName: "Ben", eligible: true }];
  deps.effectiveSelectableLogicalAgents = [{ ...deps.composerLogicalAgents[0]!, id: "agent-2" }];
  deps.requestThreadRecoveryMutation = { mutateAsync: dispatch } as never;
  useRelayStore.getState().openSession(session.id);
  const { result } = renderHook(() => useThreadDispatch(deps));
  await act(async () => {
    const sending = result.current.sendMessage();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: session.id,
      input: expect.objectContaining(kind === "delegate"
        ? {
            text: draft.includes("$team/review") ? "$team/review check the patch" : "check the patch",
            delegateAgentId: "agent-2",
            addressAgentIds: ["agent-1"],
          }
        : {
            kind: "handoff",
            targetAgentId: "agent-2",
            idempotencyKey: expect.any(String),
            ...(draft.includes("check the patch") ? { note: "check the patch" } : {}),
          }),
    }));
    accept(session);
    expect(await sending).toBe(true);
  });
});

it("sends a Project Thread with a restored room pick to the selected Agent", async () => {
  const { deps, dispatch, accept, session } = setup(true);
  deps.activeProject = { id: "project", members: [{ agentId: "agent-1", enabled: true }] } as never;
  useRelayStore.getState().openSession(session.id);
  useComposerTargetStore.setState({ projectRoomTarget: true });
  const { result } = renderHook(() => useThreadDispatch(deps));
  await act(async () => {
    const sending = result.current.sendMessage();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ addressAgentIds: ["agent-1"] }) }));
    accept(session);
    expect(await sending).toBe(true);
  });
});


it("blocks a restored Project room pick when no selected Agent is eligible", async () => {
  const { deps, dispatch, session } = setup(true);
  deps.activeProject = { id: "project", members: [{ agentId: "agent-1", enabled: true }] } as never;
  deps.threadMentionCandidates = [{ id: "agent-1", displayName: "Ada", eligible: false }];
  useRelayStore.getState().openSession(session.id);
  useComposerTargetStore.setState({ projectRoomTarget: true });
  const { result } = renderHook(() => useThreadDispatch(deps));
  await act(async () => { expect(await result.current.sendMessage()).toBe(false); });
  expect(dispatch).not.toHaveBeenCalled();
});

it("preserves implicit Project Bot addressing in its discussion", async () => {
  const { deps, dispatch, accept, session } = setup(true);
  deps.activeProject = { id: "project" } as never;
  deps.projectLeadDiscussion = true;
  useRelayStore.getState().openSession(session.id);
  useComposerTargetStore.setState({ projectRoomTarget: true });
  const { result } = renderHook(() => useThreadDispatch(deps));
  await act(async () => {
    const sending = result.current.sendMessage();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0].input.addressAgentIds).toBeUndefined();
    accept(session);
    expect(await sending).toBe(true);
  });
});

it.each([true, false])("routes multi-mentions as ordinary chat, existing=%s", async existing => {
  const { deps, dispatch, accept, session } = setup(existing);
  const members = ["agent-1", "agent-2"];
  deps.composerLogicalAgents = members.map(id => ({ ...deps.composerLogicalAgents[0]!, id }));
  deps.threadMentionCandidates = members.map(id => ({ id, displayName: id, eligible: true }));
  deps.composerRef.current!.getText = () => "@agent-1 @agent-2 Discuss";
  if (existing) useRelayStore.getState().openSession(session.id);
  else useRelayStore.getState().setComposingNew(true);
  const { result } = renderHook(() => useThreadDispatch(deps));
  await act(async () => {
    const sending = result.current.sendMessage();
    const input = existing ? dispatch.mock.calls[0]![0].input : dispatch.mock.calls[0]![0];
    expect(input).toMatchObject(existing ? { intent: "discuss", addressAgentIds: members }
      : { mode: "ask", assignments: members.map(agentId => ({ agentId })) });
    expect(input).not.toHaveProperty("deliberation");
    accept(session);
    expect(await sending).toBe(true);
  });
});

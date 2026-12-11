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

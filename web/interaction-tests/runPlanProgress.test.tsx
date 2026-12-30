import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AgentRun } from "relay-core";
import { RunPlanProgress } from "../src/components/composer/RunPlanProgress";
import type { DerivedMessage } from "../src/lib/projectMessages";

const run: AgentRun = { id: "one", agent: "codex", status: "running", startedAt: "now", artifactIds: [] };
const message: DerivedMessage = {
  kind: "agent", runId: run.id, agent: run.agent, id: "msg", timestamp: "now",
  streaming: true, stdout: "", stderr: "", collaborations: [], attachments: [],
  steps: [{ text: "Inspect", status: "completed" }, { text: "Test", status: "in_progress" }],
};
function view(current: AgentRun, msg: DerivedMessage) {
  return <RunPlanProgress messages={[msg]} runs={new Map([[current.id, current]])} agentNames={{}} onOpenMessage={vi.fn()} />;
}

it("starts collapsed, preserves a toggle during updates and resets for a new run", () => {
  const { rerender, container } = render(view(run, message));
  const panel = () => container.querySelector("details");
  expect(panel()?.open).toBe(false);
  fireEvent.click(screen.getByText(/1\/2/));
  expect(panel()?.open).toBe(true);
  rerender(view(run, { ...message, steps: [{ text: "Test", status: "completed" }] }));
  expect(screen.getByText(/1\/1/)).toBeTruthy();
  expect(panel()?.open).toBe(true);
  fireEvent.click(screen.getByText("agent_stream.subtasks"));
  expect(panel()?.open).toBe(false);
  fireEvent.click(screen.getByText(/1\/1/));
  rerender(view({ ...run, id: "two" }, { ...message, runId: "two" }));
  expect(panel()?.open).toBe(false);
});

it("hides empty, superseded and finished plans", () => {
  const { rerender, container } = render(view(run, { ...message, steps: [] }));
  expect(container.childElementCount).toBe(0);
  rerender(view(run, { ...message, streaming: false }));
  expect(container.childElementCount).toBe(0);
  for (const status of ["cancelled", "completed", "failed"] as const) {
    rerender(view({ ...run, status }, message));
    expect(container.childElementCount).toBe(0);
  }
});

it("keeps parallel agents' plans distinct while the current round remains open", () => {
  const a = { ...run, logicalAgentId: "a" };
  const b = { ...run, id: "two", logicalAgentId: "b" };
  const onOpenMessage = vi.fn();
  const props = {
    onOpenMessage,
    runs: new Map([[a.id, a], [b.id, b]]),
    agentNames: { a: "Ada", b: "Max" }, roundId: "round",
  };
  const { rerender, container } = render(<RunPlanProgress {...props} messages={[message]} />);
  fireEvent.click(screen.getByText(/1\/2/));
  rerender(<RunPlanProgress {...props} messages={[message, { ...message, id: "second", runId: b.id }]} />);
  expect(container.querySelector("details")?.open).toBe(true);
  expect(screen.getByText(/2\/4/)).toBeTruthy();
  expect(container.querySelector(".run-plan-current")?.textContent).toBe("Ada · Test");
  fireEvent.click(screen.getByRole("button", { name: /Ada · Test/ }));
  expect(onOpenMessage).toHaveBeenLastCalledWith("msg");
  fireEvent.click(screen.getByRole("button", { name: /Max · Test/ }));
  expect(onOpenMessage).toHaveBeenLastCalledWith("second");
  expect(screen.getByText("Max · Test")).toBeTruthy();
});

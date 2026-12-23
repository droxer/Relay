import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { DeliberationPicker } from "../src/components/composer/DeliberationPicker";
import { threadMessageOperationKey } from "../src/lib/messageRouting";
import type { UserAgent } from "../src/types";

it("selects participants, restricts the arbiter to members, and changes the limit", async () => {
  const user = userEvent.setup();
  function Harness() {
    const [value, setValue] = useState<Parameters<typeof DeliberationPicker>[0]["value"]>(null);
    return <><DeliberationPicker agents={[
      { id: "a", displayName: "Alice", executorKind: "codex" },
      { id: "b", displayName: "Bob", executorKind: "claude" },
      { id: "c", displayName: "Unsupported", executorKind: "opencode" },
    ] as UserAgent[]} value={value} onChange={setValue} disabled={false} /><output>{JSON.stringify(value)}</output></>;
  }
  render(<Harness />);
  await user.click(screen.getByRole("checkbox", { name: "deliberation.enable" }));
  expect(screen.queryByText("Unsupported")).toBeNull();
  await user.click(screen.getByRole("checkbox", { name: "Alice" }));
  await user.click(screen.getByRole("checkbox", { name: "Bob" }));
  await user.selectOptions(screen.getByLabelText("deliberation.arbiter"), "b");
  await user.selectOptions(screen.getByLabelText("deliberation.rounds"), "5");
  expect(screen.getByRole("status").textContent).toContain('"arbiterAgentId":"b","maxRounds":5');
  await user.click(screen.getByRole("checkbox", { name: "Bob" }));
  expect((screen.getByLabelText("deliberation.arbiter") as HTMLSelectElement).value).toBe("a");
});

it("separates retries for ordinary messages, arbiters and round limits", () => {
  const input = { sessionId: "thread", text: "topic", intent: "discuss" as const, addressAgentIds: ["a", "b"] };
  const keys = [undefined, { arbiterAgentId: "a", maxRounds: 1 }, { arbiterAgentId: "b", maxRounds: 1 }, { arbiterAgentId: "a", maxRounds: 2 }]
    .map(deliberation => threadMessageOperationKey({ ...input, deliberation }));
  expect(new Set(keys).size).toBe(4);
});


it.each(["意见一致", "分歧已裁决", "达到讨论上限，请负责人判断"])("preserves the result and minority rationale: %s", async label => {
  const { DeliberationResult } = await import("../src/components/DeliberationResult");
  const outcome = `${label}（仅建议）\n分歧与少数意见：保留旧方案\n建议：评估新方案\n依据：成本证据`;
  const { container } = render(<DeliberationResult session={{ collaborationRounds: [{ deliberation: { arbiterAgentId: "a", maxRounds: 1 } }], finalOutcome: outcome, workOutcome: label.startsWith("达到") ? "blocked" : "reported_done" } as unknown as import("../src/types").RelaySession} />);
  expect(container.textContent).toContain(outcome);
  expect(container.querySelector("button")).toBeNull();
  expect(screen.queryByText("deliberation.blocked") !== null).toBe(label.startsWith("达到"));
});

it("keeps older downloads available without exposing the active ballot", async () => {
  const { DeliberationResult } = await import("../src/components/DeliberationResult");
  const session = {
    id: "thread",
    status: "running",
    activeRoundId: "current",
    collaborationRounds: ["old", "recent", "current"].map(roundId => ({
      roundId, deliberation: { arbiterAgentId: "a", maxRounds: 3 }, assignments: [{ assignmentId: roundId }],
    })),
    agentRuns: ["old", "recent", "recent", "current"].map(assignmentId => ({ assignmentId })),
  } as unknown as import("../src/types").RelaySession;
  const { container } = render(<DeliberationResult session={session} />);
  expect(Array.from(container.querySelectorAll("a"), link => link.getAttribute("href"))).toEqual([
    "/api/v1/threads/thread/deliberations/recent/export?ballot=1",
    "/api/v1/threads/thread/deliberations/recent/export?ballot=2",
    "/api/v1/threads/thread/deliberations/recent/export",
    "/api/v1/threads/thread/deliberations/old/export?ballot=1",
  ]);
});

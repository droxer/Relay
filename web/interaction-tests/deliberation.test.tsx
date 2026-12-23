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
    return (
      <>
        <DeliberationPicker
          agents={[
            { id: "a", displayName: "Alice", executorKind: "codex", availability: "ready", enabled: true },
            { id: "b", displayName: "Bob", executorKind: "claude", availability: "ready", enabled: true },
            { id: "c", displayName: "Unsupported", executorKind: "opencode", availability: "ready", enabled: true },
          ] as UserAgent[]}
          value={value}
          onChange={setValue}
          disabled={false}
        />
        <output>{JSON.stringify(value)}</output>
      </>
    );
  }
  render(<Harness />);
  await user.click(screen.getByRole("checkbox", { name: "deliberation.enable" }));
  await user.click(screen.getByRole("button", { name: "deliberation.independent" }));
  expect(screen.queryByText("Unsupported")).toBeNull();
  await user.click(screen.getByRole("checkbox", { name: "Alice" }));
  await user.click(screen.getByRole("checkbox", { name: "Bob" }));

  await user.click(screen.getByRole("combobox", { name: "deliberation.arbiter" }));
  await user.click(await screen.findByRole("option", { name: /Bob/ }));

  await user.click(screen.getByRole("combobox", { name: "deliberation.rounds" }));
  const roundOptions = await screen.findAllByRole("option", { name: "deliberation.round_limit_option" });
  await user.click(roundOptions[4]);

  expect(screen.getByText(/"arbiterAgentId":"b","maxRounds":5/)).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "deliberation.collapse" }));
  expect(screen.queryByRole("group", { name: "deliberation.participants" })).toBeNull();
  expect(screen.getByText("deliberation.summary_meta")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "deliberation.expand" }));
  await user.click(screen.getByRole("checkbox", { name: "Bob" }));
  expect(screen.getByRole("combobox", { name: "deliberation.arbiter" }).textContent).toContain("Alice");
});

it("explains when fewer than two eligible agents exist or images are attached", async () => {
  const user = userEvent.setup();
  const { rerender } = render(
    <DeliberationPicker
      agents={[{ id: "c", displayName: "Only", executorKind: "opencode", availability: "ready", enabled: true }] as UserAgent[]}
      value={null}
      onChange={() => {}}
      disabled={false}
    />,
  );
  rerender(
    <DeliberationPicker
      agents={[{ id: "c", displayName: "Only", executorKind: "opencode", availability: "ready", enabled: true }] as UserAgent[]}
      value={{ agentIds: [], arbiterAgentId: "", maxRounds: 2 }}
      onChange={() => {}}
      disabled={false}
      hasImages
      hasMentionAction
    />,
  );
  expect(screen.getByText("deliberation.no_eligible")).toBeTruthy();
  expect(screen.getByText("deliberation.text_only_notice")).toBeTruthy();
  expect(screen.getByText("deliberation.action_conflict_notice")).toBeTruthy();
  expect(user).toBeTruthy();
});

it("separates retries for ordinary messages, arbiters and round limits", () => {
  const input = { sessionId: "thread", text: "topic", intent: "discuss" as const, addressAgentIds: ["a", "b"] };
  const keys = [undefined, { arbiterAgentId: "a", maxRounds: 1 }, { arbiterAgentId: "b", maxRounds: 1 }, { arbiterAgentId: "a", maxRounds: 2 }]
    .map((deliberation) => threadMessageOperationKey({ ...input, deliberation }));
  expect(new Set(keys).size).toBe(4);
});

it.each(["意见一致", "分歧已裁决", "达到讨论上限，请负责人判断"])("preserves the structured result and minority rationale: %s", async (label) => {
  const { DeliberationResult } = await import("../src/components/DeliberationResult");
  const outcome = `第 2 轮 · ${label}（仅建议）\n分歧与少数意见：保留旧方案\n建议：评估新方案\n依据：成本证据`;
  const { container } = render(
    <DeliberationResult
      session={{
        collaborationRounds: [{ deliberation: { arbiterAgentId: "a", maxRounds: 2 } }],
        finalOutcome: outcome,
        workOutcome: label.startsWith("达到") ? "blocked" : "reported_done",
      } as unknown as import("../src/types").RelaySession}
    />,
  );
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getByText("保留旧方案")).toBeTruthy();
  expect(screen.getByText("评估新方案")).toBeTruthy();
  expect(screen.getByText("成本证据")).toBeTruthy();
  expect(screen.getByText("deliberation.advice_only")).toBeTruthy();
  expect(container.querySelector("button")).toBeNull();
  expect(screen.queryByText("deliberation.blocked") !== null).toBe(label.startsWith("达到"));
});

it("shows participants from the immutable round snapshot and marks the arbiter", async () => {
  const { DeliberationResult } = await import("../src/components/DeliberationResult");
  const { container } = render(
    <DeliberationResult
      session={{
        id: "thread",
        collaborationRounds: [{
          roundId: "r1",
          deliberation: { arbiterAgentId: "b", maxRounds: 2 },
          participantNames: { a: "Atlas", b: "Beacon" },
          assignments: [
            { assignmentId: "asg-a", agentId: "a" },
            { assignmentId: "asg-b", agentId: "b" },
            { assignmentId: "asg-judge", agentId: "b", synthesizer: true },
          ],
        }],
        agentRuns: [{ assignmentId: "asg-a" }],
        finalOutcome: "第 1 轮 · 意见一致（仅建议）\n分歧与少数意见：无\n建议：采用方案 A\n依据：延迟更低",
        workOutcome: "reported_done",
      } as unknown as import("../src/types").RelaySession}
      logicalAgentNames={{ a: "Renamed Atlas", b: "Renamed Beacon" }}
      logicalAgentImages={{ a: "/atlas.png" }}
    />,
  );
  const items = Array.from(container.querySelectorAll(".deliberation-participant"));
  expect(items).toHaveLength(2);
  expect(items[0].textContent).toBe("Atlas");
  expect(items[0].hasAttribute("data-arbiter")).toBe(false);
  expect(items[0].querySelector("img")?.getAttribute("src")).toBe("/atlas.png");
  expect(items[1].textContent).toContain("Beacon");
  expect(items[1].textContent).toContain("deliberation.arbiter_tag");
  expect(items[1].hasAttribute("data-arbiter")).toBe(true);
});

it("omits the roster cleanly when a legacy round carries no names or assignments", async () => {
  const { DeliberationResult } = await import("../src/components/DeliberationResult");
  const { container } = render(
    <DeliberationResult
      session={{
        id: "thread",
        collaborationRounds: [{
          roundId: "legacy",
          deliberation: { arbiterAgentId: "a", maxRounds: 1 },
        }],
        finalOutcome: "意见一致（仅建议）\n分歧与少数意见：无\n建议：维持现状\n依据：成本低",
        workOutcome: "reported_done",
      } as unknown as import("../src/types").RelaySession}
    />,
  );
  expect(container.querySelector(".deliberation-roster")).toBeNull();
});

it("renders fallback summary text when outcome format is unstructured", async () => {
  const { DeliberationResult } = await import("../src/components/DeliberationResult");
  render(
    <DeliberationResult
      session={{
        collaborationRounds: [{ deliberation: { arbiterAgentId: "a", maxRounds: 1 } }],
        finalOutcome: "请负责人判断。讨论未收齐有效观点、证据或裁决依据。",
        workOutcome: "blocked",
      } as unknown as import("../src/types").RelaySession}
    />,
  );
  expect(screen.getByText("请负责人判断。讨论未收齐有效观点、证据或裁决依据。")).toBeTruthy();
  expect(screen.getByText("deliberation.blocked")).toBeTruthy();
});

it("renders participant and arbiter replies with semantic status badges", async () => {
  const { discussionReply } = await import("../src/components/DeliberationResult");
  const t = ((key: string) => key) as unknown as import("i18next").TFunction;
  const participant = render(
    discussionReply("claude", JSON.stringify({ position: "Keep A", evidence: "Logs show lower latency" }), t),
  );
  expect(participant.getByText("deliberation.submission_badge")).toBeTruthy();
  expect(participant.getByText("deliberation.support")).toBeTruthy();
  expect(participant.getByText("Logs show lower latency")).toBeTruthy();
  participant.unmount();

  const arbiter = render(
    discussionReply(
      "codex",
      JSON.stringify({ status: "decided", recommendation: "Ship A", disagreement: "B costs less", rationale: "Latency SLA" }),
      t,
    ),
  );
  expect(arbiter.getByText("deliberation.arbiter_badge")).toBeTruthy();
  expect(arbiter.getByText("deliberation.status_decided")).toBeTruthy();
  expect(arbiter.getByText("Ship A")).toBeTruthy();
  expect(arbiter.getByText("B costs less")).toBeTruthy();
  expect(arbiter.getByText("Latency SLA")).toBeTruthy();
});

it("keeps older downloads available without exposing the active ballot", async () => {
  const { DeliberationResult } = await import("../src/components/DeliberationResult");
  const session = {
    id: "thread",
    status: "running",
    activeRoundId: "current",
    collaborationRounds: ["old", "recent", "current"].map((roundId) => ({
      roundId,
      deliberation: { arbiterAgentId: "a", maxRounds: 3 },
      assignments: [{ assignmentId: roundId }],
    })),
    agentRuns: ["old", "recent", "recent", "recent", "current"].map((assignmentId, index) => ({ assignmentId, rewound: index === 1 })),
  } as unknown as import("../src/types").RelaySession;
  const { container } = render(<DeliberationResult session={session} />);
  expect(Array.from(container.querySelectorAll("a"), (link) => link.getAttribute("href"))).toEqual([
    "/api/v1/threads/thread/deliberations/recent/export?ballot=1",
    "/api/v1/threads/thread/deliberations/recent/export?ballot=2",
    "/api/v1/threads/thread/deliberations/recent/export",
    "/api/v1/threads/thread/deliberations/old/export?ballot=1",
  ]);
});

it("caps open discussion at six without silently dropping members when switching modes", async () => {
  const user = userEvent.setup();
  const agents = Array.from({ length: 7 }, (_, index) => ({
    id: String(index), displayName: `Agent ${index}`, executorKind: "codex", enabled: true,
  })) as UserAgent[];
  function Harness() {
    const [value, setValue] = useState<Parameters<typeof DeliberationPicker>[0]["value"]>({
      mode: "open", agentIds: agents.slice(0, 6).map(a => a.id), arbiterAgentId: "0", maxRounds: 2,
    });
    return <DeliberationPicker agents={agents} value={value} onChange={setValue} disabled={false} />;
  }
  render(<Harness />);
  const seventh = () => screen.getByRole<HTMLInputElement>("checkbox", { name: "Agent 6" });
  expect(seventh().hasAttribute("data-disabled")).toBe(true);
  expect(screen.queryByRole("combobox", { name: "deliberation.rounds" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "deliberation.independent" }));
  await user.click(seventh());
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "deliberation.open" }).disabled).toBe(true);
});

it("keeps pause events scoped to their discussion across live updates", async () => {
  const { applySessionEvent } = await import("../src/lib/sessionEvents");
  const session = { activeRoundId: "current", events: [], agentRuns: [] } as unknown as import("../src/types").RelaySession;
  const pause = {
    id: "event", sessionId: "thread", timestamp: "2026-11-01T10:00:00Z",
    type: "discussion.pause", roundId: "current", actorUserId: "owner", paused: true,
  } as const;
  const paused = applySessionEvent(session, pause);
  expect(paused.discussionPaused).toBe(true);
  expect(applySessionEvent(paused, { ...pause, id: "old", roundId: "old", paused: false }).discussionPaused).toBe(true);
  expect(applySessionEvent(paused, { ...pause, id: "resume", paused: false }).discussionPaused).toBe(false);
});

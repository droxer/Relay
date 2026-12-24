import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { threadMessageOperationKey } from "../src/lib/messageRouting";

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

it("gives the discussion pause priority over computer waits and keeps observers read-only", async () => {
  const { DiscussionProgress } = await import("../src/components/DeliberationResult");
  const session = {
    activeRoundId: "round",
    collaborationRounds: [{
      roundId: "round", deliberation: { mode: "open", conversational: true },
      assignments: [{ assignmentId: "turn", agentId: "a" }], participantNames: { a: "Ada" },
    }],
    agentRuns: [{ assignmentId: "turn", status: "running" }],
  } as unknown as import("../src/types").RelaySession;
  const { rerender } = render(<DiscussionProgress session={session} />);
  expect(screen.getByRole("status").textContent).toBe("deliberation.replying");
  expect(screen.getByRole("button", { name: "deliberation.pause" }).getAttribute("aria-description")).toBe("deliberation.pausing");
  const pausing = { ...session, discussionPaused: true };
  rerender(<DiscussionProgress session={pausing} />);
  expect(screen.getByRole("status").textContent).toBe("deliberation.finishing");
  const idle = { ...pausing, agentRuns: [] };
  rerender(<DiscussionProgress session={idle} queueCause="dispatch" />);
  expect(screen.getByRole("status").textContent).toBe("deliberation.paused");
  expect(screen.getByRole("button", { name: "deliberation.resume" })).toBeTruthy();
  rerender(<DiscussionProgress session={{ ...idle, discussionPaused: false }} queueCause="offline" readOnly />);
  expect(screen.getByRole("status").textContent).toBe("deliberation.offline");
  expect(screen.queryByRole("button")).toBeNull();
});

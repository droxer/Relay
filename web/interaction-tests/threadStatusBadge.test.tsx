import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ThreadMeta } from "../src/components/ThreadMeta";
import { ThreadStatusBadge } from "../src/components/ThreadStatusBadge";
import type { RelaySession } from "../src/types";

vi.mock("../src/hooks/useProjectLookup", () => ({ useProjectLookup: () => () => undefined }));

function session(extra: object): RelaySession {
  return { status: "completed", agentRuns: [], ...extra } as RelaySession;
}

it.each([
  [{}, "ready", "neutral"],
  [{ status: "failed" }, "failed", "danger"],
  [{ status: "cancelled" }, "cancelled", "neutral"],
  [{ workOutcome: "blocked" }, "waiting_for_human", "warning"],
  [{ status: "running", execution: { phase: "terminal", blockingReason: "workflow_blocked" } }, "waiting_for_human", "warning"],
  [{ status: "running", permissionRequests: [{}], execution: { phase: "running" } }, "waiting_for_human", "warning"],
  [{ status: "running", execution: { phase: "terminal" } }, "ready", "neutral"],
  [{ execution: { phase: "queued" } }, "queued", "neutral"],
  [{ execution: { phase: "running" } }, "running", "info"],
  [{ workOutcome: "blocked", execution: { phase: "running" } }, "running", "info"],
  [{ execution: { phase: "stopping" } }, "stopping", "warning"],
  [{ execution: { phase: "finalizing" } }, "finalizing", "info"],
  [{ execution: { phase: "unresponsive" } }, "unresponsive", "danger"],
  [{ execution: { phase: "recovery_required" } }, "recovery_required", "danger"],
] as const)("shows conversation activity for %j", (extra, state, variant) => {
  const { container } = render(<ThreadStatusBadge session={session(extra)} />);
  const badge = container.querySelector(".thread-status-badge")!;
  expect(badge.getAttribute("data-state")).toBe(state);
  expect(badge.getAttribute("data-variant")).toBe(variant);
  expect(badge.getAttribute("title")).toBe(badge.textContent);
  expect(badge.querySelector("svg")).toBeTruthy();
  expect(badge.querySelector(".task-status-icon")).toBeNull();
});

it.each(["queued", "starting", "running"] as const)(
  "hides the header status badge for %s while the open transcript shows live progress",
  (phase) => {
    const active = session({ status: "running", execution: { phase } });
    const { container, rerender } = render(
      <ThreadMeta session={active} participants={[]} computer={null} mobileActive={false} onOpenProject={vi.fn()} liveProgressInTranscript />,
    );
    expect(container.querySelector(".thread-status-badge")).toBeNull();

    rerender(
      <ThreadMeta session={active} participants={[]} computer={null} mobileActive={false} onOpenProject={vi.fn()} liveProgressInTranscript={false} />,
    );
    expect(container.querySelector(".thread-status-badge")?.getAttribute("data-state")).toBe(phase);
  },
);

it.each([
  [{ status: "running", execution: { phase: "stopping" } }, "stopping"],
  [{ status: "running", execution: { phase: "unresponsive" } }, "unresponsive"],
  [{ status: "running", execution: { phase: "recovery_required" } }, "recovery_required"],
  [{ status: "running", permissionRequests: [{}], execution: { phase: "running" } }, "waiting_for_human"],
] as const)("retains the header status badge for %s even while live progress is active", (extra, expected) => {
  const { container } = render(
    <ThreadMeta session={session(extra)} participants={[]} computer={null} mobileActive={false} onOpenProject={vi.fn()} liveProgressInTranscript />,
  );
  expect(container.querySelector(".thread-status-badge")?.getAttribute("data-state")).toBe(expected);
});

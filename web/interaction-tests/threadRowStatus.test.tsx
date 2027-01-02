import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WorkspaceActivities } from "../src/components/workspace/WorkspacePrimitives";
import { ThreadRow } from "../src/components/ThreadRow";
import type { RelaySession, RelayTaskListItem, SessionSummary } from "../src/types";
import type { ThreadItem } from "../src/lib/threads";
import { groupThreads } from "../src/lib/threadGroups";
import { mergeSessionSummaries } from "../src/lib/sessionPollMerge";

// The shared setup's `t` drops interpolation; this file asserts the name that
// fills `{{agent}}`, so its `t` keeps it.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { agent?: string }) => (options?.agent ? `${key}:${options.agent}` : key),
    i18n: { language: "en" },
  }),
}));

function session(id: string, status: string, extra: Partial<RelaySession> = {}): RelaySession {
  return {
    id,
    taskGoal: `Thread ${id}`,
    status,
    updatedAt: "2026-09-01T00:00:00Z",
    agentRuns: [],
    ...extra,
  } as unknown as RelaySession;
}

function renderRow(item: ThreadItem, tone: "attn" | "run" | "idle", layout: "full" | "nested" = "full") {
  const { container } = render(
    <ul>
      <ThreadRow
        item={item}
        tone={tone}
        layout={layout}
        selected={false}
        onSelect={vi.fn()}
        now={Date.parse("2026-09-01T00:05:00Z")}
      />
    </ul>,
  );
  return container;
}

it.each([false, true])("shows associated Agent avatars on Activities rows (task=%s)", (task) => {
  const onSelect = vi.fn();
  const participants = [
    { id: "ada", displayName: "Ada", profileImageUrl: "/profile-images/ada.png" },
    { id: "grace", displayName: "Grace", profileImageUrl: "/profile-images/grace.png" },
  ];
  const item: ThreadItem = {
    session: session("avatars", "completed"), participants,
    ...(task ? { origin: { kind: "backlog", taskId: "task", ref: "#1", title: "Task", status: "done" } } satisfies Partial<ThreadItem> : {}),
  };
  const { container } = render(<ul><ThreadRow item={item} tone="idle" selected={false} onSelect={onSelect} now={0} /></ul>);
  const row = screen.getByRole("button", { name: /Thread avatars/ });
  expect(row.getAttribute("aria-label")).toContain("Ada, Grace");
  expect(container.querySelectorAll(".avatar-stack img")).toHaveLength(2);
  expect(container.querySelector("img")?.getAttribute("src")).toBe(participants[0].profileImageUrl);
  fireEvent.click(row);
  expect(onSelect).toHaveBeenCalledWith("avatars");
  fireEvent.error(container.querySelector("img")!);
  expect(container.querySelector(".avatar-stack-face .identity-mark")).not.toBeNull();
});

it("folds a large room and keeps Agents without photos visible", () => {
  const container = renderRow({
    session: session("room", "completed"),
    participants: ["Ada", "Grace", "Linus", "Margaret"].map(displayName => ({ id: displayName, displayName })),
  }, "idle");
  expect(container.querySelectorAll(".avatar-stack-face .identity-mark")).toHaveLength(2);
  expect(container.querySelector(".avatar-stack-more")?.textContent).toBe("+2");
  expect(container.querySelector(".avatar-stack-more")?.getAttribute("title")).toBe("Linus, Margaret");
});

it("uses runtime marks for legacy rows without a resolvable Agent roster", () => {
  const container = renderRow({ session: session("legacy", "completed", { currentAgent: "codex" }) }, "idle");
  expect(container.querySelector(".avatar-stack-face")?.getAttribute("title")).toBe("Codex");
  expect(container.querySelector(".avatar-stack-face svg")).not.toBeNull();
});

it("keeps a done task's summary row out of needsYou with no waiting subline", () => {
  const [thread] = mergeSessionSummaries([], [{
    ...session("done-task", "completed"), workOutcome: "blocked",
    eventCount: 10, runCount: 1, artifactCount: 0,
  } as SessionSummary]);
  const tasks = [{ id: "task", status: "done", linkedSessionIds: [thread.id] }] as RelayTaskListItem[];
  const item: ThreadItem = { session: thread, origin: { kind: "backlog", taskId: "task", ref: "#1", title: "Task", status: "done" } };
  const groups = groupThreads([item], tasks);
  expect(groups.needsYou).toHaveLength(0);
  expect(groups.idle).toEqual([item]);
  const container = renderRow(groups.idle[0], "idle");
  expect(container.querySelector(".task-status-icon")?.getAttribute("data-status")).toBe("done");
  expect(container.querySelector(".conversation-status")).toBeNull();
  expect(container.textContent).not.toContain("thread.statuses.waiting_for_human");
  expect(container.querySelector(".conversation-ref")?.textContent).toBe("#1");
});

it("shows no task number on a plain chat row", () => {
  const container = renderRow({ session: session("chat", "completed") }, "idle");
  expect(container.querySelector(".conversation-ref")).toBeNull();
});

it("updates a blocked task thread's icon and accessible status as soon as it resumes", () => {
  const item: ThreadItem = {
    session: session("retry", "running", { execution: { phase: "terminal" } as never }),
    origin: { kind: "backlog", taskId: "task", ref: "#1", title: "Task", status: "blocked" },
  };
  const row = (value: ThreadItem, tone: "idle" | "run" | "queued") => (
    <ul><ThreadRow item={value} tone={tone} selected={false} onSelect={vi.fn()} now={0} /></ul>
  );
  const { container, rerender } = render(row(item, "idle"));
  const iconStatus = () => container.querySelector(".task-status-icon")?.getAttribute("data-status");
  expect(iconStatus()).toBe("blocked");

  for (const [phase, tone] of [["queued", "queued"], ["running", "run"]] as const) {
    rerender(row({ ...item, session: { ...item.session, execution: { phase } as never } }, tone));
    expect(iconStatus()).toBe(phase);
    expect(screen.getByRole("button", { name: /Thread retry/ }).getAttribute("aria-label")).toContain(`thread.execution_${phase}`);
  }
});

it("marks a task thread's state, including when it is settled", () => {
  for (const [status, iconStatus] of [
    ["waiting_for_human", "waiting_for_human"],
    ["running", "running"],
    ["completed", "done"],
  ] as const) {
    const container = renderRow(
      { session: session(status, status), origin: { kind: "backlog", taskId: "task", ref: "#1", title: "Task" } },
      status === "waiting_for_human" ? "attn" : status === "running" ? "run" : "idle",
    );
    const marks = container.querySelectorAll(".task-status-icon");
    expect(marks.length).toBe(1);
    expect(marks[0].getAttribute("data-status")).toBe(iconStatus);
    // Both row layouts keep status icons aligned before the title.
    expect(container.querySelector(".conversation-identity")?.firstElementChild).toBe(marks[0]);
    screen.getByText(`Thread ${status}`);
  }
});

it("shows a conversation recovery badge when the computer is unresponsive", () => {
  const container = renderRow(
    { session: session("x", "running", { execution: { phase: "unresponsive" } as never }) },
    "run",
  );
  expect(container.querySelector(".task-status-icon")).toBeNull();
  expect(container.querySelector(".thread-status-badge")?.getAttribute("data-state")).toBe("unresponsive");
});

it.each(["failed", "cancelled"])("keeps a done Task settled after a %s follow-up", status => {
  const origin = { kind: "backlog", taskId: "task", ref: "#541", title: "Task", status: "done" } as const;
  const row = renderRow({ session: session("follow-up", status), origin }, "idle");
  expect(row.querySelector(".task-status-icon")?.getAttribute("data-status")).toBe("done");
  expect(row.querySelector(".conversation-status")).toBeNull();
});

it("shows an actual execution failure for a blocked Task", () => {
  const origin = { kind: "backlog", taskId: "task", ref: "#1", title: "Task", status: "blocked" } as const;
  const row = renderRow({ session: session("blocked", "failed"), origin }, "idle");
  expect(row.querySelector(".conversation-status")?.textContent).toBe("thread.statuses.failed");
});

it("keeps failure and cancellation status for task threads", () => {
  const failed = renderRow({ session: session("f", "failed"), origin: { kind: "backlog", taskId: "task", ref: "#1", title: "Task" } }, "idle").querySelector(".task-status-icon");
  expect(failed?.getAttribute("data-status")).toBe("blocked");

  // Cancellation uses the same slashed ring as the task board.
  const cancelled = renderRow({ session: session("c", "cancelled"), origin: { kind: "routine", taskId: "auto", ref: "#1", title: "Automation" } }, "idle").querySelector(".task-status-icon");
  expect(cancelled?.getAttribute("data-status")).toBe("cancelled");
});

it("never draws the state twice on one row", () => {
  // A running row names its agent alongside a single status icon.
  const container = renderRow(
    { session: session("r", "running"), runningAgent: "claude" } as ThreadItem,
    "run",
  );
  expect(container.querySelectorAll(".thread-status-badge").length).toBe(1);
  expect(container.querySelector(".task-status-icon")).toBeNull();
  expect(container.querySelector(".conversation-subline")).toBeTruthy();
});

it("names the running agent, never its executor kind", () => {
  // Several named agents share one runtime, so "Claude is working" named
  // nobody — the row speaks the logical agent's name, or just "Running".
  const named = renderRow(
    { session: session("n", "running", { execution: { phase: "running" } as never }), runningAgent: "claude", runningAgentName: "Ada" },
    "run",
  );
  expect(named.querySelector(".conversation-status")?.textContent).toBe("thread.agent_working:Ada");

  const unnamed = renderRow({ session: session("u", "running", { execution: { phase: "running" } as never }), runningAgent: "claude" }, "run");
  expect(unnamed.querySelector(".conversation-status")?.textContent).toBe("thread.group_running");
});

it("hides the selected row's live progress label while the transcript owns progress", () => {
  const runningItem: ThreadItem = { session: session("active", "running"), runningAgentName: "Ada" };
  const row = (item: ThreadItem, tone: "run" | "queued", runStartingInTranscript: boolean) => (
    <ul><ThreadRow item={item} tone={tone} selected onSelect={vi.fn()} now={0} runStartingInTranscript={runStartingInTranscript} /></ul>
  );
  const { container, rerender } = render(row(runningItem, "run", true));
  expect(container.querySelector(".conversation-status")).toBeNull();
  expect(screen.getByRole("button", { name: /Thread active/ })).toBeTruthy();
  rerender(row(runningItem, "run", false));
  expect(container.querySelector(".conversation-status")?.textContent).toBe("thread.agent_working:Ada");

  const queuedItem: ThreadItem = {
    session: session("queued", "running", { execution: { phase: "queued", queueWaitConfirmed: true } as never }),
  };
  rerender(row(queuedItem, "queued", true));
  expect(container.querySelector(".conversation-status")).toBeNull();
  rerender(row(queuedItem, "queued", false));
  expect(container.querySelector(".conversation-status")?.textContent).toBe("thread.execution_queued");
});

it.each(["completed", "cancelled", "failed"])("gives a settled standalone %s conversation its own badge and chat kind label", (status) => {
  const container = renderRow({ session: session("chat", status, { execution: { phase: "terminal" } as never }) }, "idle");
  expect(container.querySelector(".task-status-icon")).toBeNull();
  expect(container.querySelector(".thread-status-badge")?.getAttribute("data-state")).toBe(status === "completed" ? "ready" : status);
  expect(container.querySelector(".conversation-status")).toBeNull();
  expect(container.querySelector(".conversation-kind")?.textContent).toBe("thread.kind_chat");
  expect(screen.getByRole("button", { name: /Thread chat/ }).getAttribute("aria-label")).not.toContain("thread.group_idle");
});

it("keeps a conversation badge distinct from task status in nested project rows", () => {
  const container = renderRow({ session: session("project-chat", "cancelled", { projectId: "project" }), projectName: "Website" }, "idle", "nested");
  expect(container.querySelector(".task-status-icon")).toBeNull();
  expect(container.querySelector(".thread-status-badge")?.getAttribute("data-state")).toBe("cancelled");
  expect(screen.getByRole("button", { name: /Thread project-chat/ }).getAttribute("aria-label")).not.toContain("thread.group_idle");
});

it.each(["backlog", "assigned", "queued", "running", "waiting_for_human", "review", "done", "blocked", "cancelled"] as const)(
  "uses the linked task's %s status even after the thread completes",
  (status) => {
    for (const layout of ["full", "nested"] as const) {
      const container = renderRow({
        session: session(`task-${status}-${layout}`, "completed"),
        origin: { kind: "backlog", taskId: "task", ref: "#1", title: "Task", status },
      }, "idle", layout);
      expect(container.querySelector(".task-status-icon")?.getAttribute("data-status")).toBe(status);
      expect(container.querySelector(".state-mark")).toBeNull();
      expect(container.querySelector(".conversation-row-inner")?.getAttribute("aria-label")).toContain(`backlog.statuses.${status}`);
    }
  },
);

it("omits completion from workspace thread rows while keeping run counts and failures", () => {
  render(<WorkspaceActivities onOpenThread={vi.fn()} brief={{
    activeRuns: [], tasks: [],
    sessions: [
      { id: "a", title: "Answered", status: "completed", runCount: 2 },
      { id: "b", title: "Interrupted", status: "failed", runCount: 1 },
    ],
  }} />);
  const answered = screen.getByRole("button", { name: /Answered/ });
  expect(answered.textContent).toContain("workspace.session_runs");
  expect(answered.textContent).not.toContain("thread.statuses.completed");
  expect(screen.getByRole("button", { name: /Interrupted/ }).textContent).toContain("thread.statuses.failed");
});

it.each([["feishu", "Feishu"], ["telegram", "Telegram"]] as const)(
  "identifies %s in Project Discussions and the open conversation",
  async (chatProvider, name) => {
    const { ThreadHeader } = await import("../src/components/ThreadHeader");
    const thread = session("launch", "completed", { projectId: "project", chatProvider, title: "Launch plan" });
    const { container } = render(<>
      <ul className="conversation-rows"><ThreadRow item={{ session: thread }} discussion tone="idle"
        selected={false} onSelect={vi.fn()} now={Date.parse(thread.updatedAt)} /></ul>
      <ThreadHeader activeSession={thread} artifactCount={0} spaceOpen={false} threadListHidden={false}
        onToggleSpace={vi.fn()} onToggleThreadList={vi.fn()} onBackToThreads={vi.fn()} />
    </>);
    expect(container.querySelector(".conversation-row-inner")?.getAttribute("aria-label")).toContain(name);
    expect(container.querySelector(".conversation-row .chat-source")?.textContent).toBe(name);
    expect(container.querySelector(".chat-header .chat-source")?.textContent).toBe(name);
    expect(container.querySelector("h2")?.textContent).toBe("Launch plan");
  },
);

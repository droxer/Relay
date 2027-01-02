import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { HomePage } from "../src/components/home/HomePage";
import { HomeQueueItem } from "../src/components/home/HomeQueueItem";
import { HomeQueue } from "../src/components/home/HomeQueue";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import type { HomeItem } from "../src/lib/homeQueue";
import type { HomeActions } from "../src/components/home/useHomeActions";
import type { CurrentUser, DaemonNodeMonitorRecord, RelaySession, RelayTaskListItem } from "../src/types";

it("opens the Start here thread without composing or sending a reply", async () => {
  const answerWait = vi.fn();
  const onOpen = vi.fn();
  const item = {
    kind: "wait", key: "task:t", stamp: "now", tier: "needs_you", since: "now",
    task: { id: "t", title: "Choose a plan" },
    awaiting: { kind: "question", questionId: "q", sessionId: "s", text: "Which plan?", options: ["Annual", "Monthly"], notes: [], resumable: true },
  } as HomeItem;
  render(<HomeQueue items={[item]} actions={{ answerWait } as unknown as HomeActions}
    agentName={() => null} projectName={() => null} sinceLabel={() => "now"}
    hrefFor={() => "/threads/s"} onOpen={onOpen} allTasksHref="/tasks" onOpenAllTasks={vi.fn()} />);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Annual" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "home.open_thread" }));
  expect(onOpen).toHaveBeenCalledWith(item);
  expect(answerWait).not.toHaveBeenCalled();
});

it("takes every Up next row to its thread instead of acting from Home", async () => {
  const answerPermission = vi.fn();
  const onOpen = vi.fn();
  const item = {
    kind: "permission", key: "permission:s:r", stamp: "now", tier: "paused", since: "now",
    session: { id: "s", title: "Migrate billing" },
    request: { id: "r", toolName: "Bash", input: "rm -rf build", agent: "claude" },
  } as unknown as HomeItem;
  render(<HomeQueueItem item={item} actions={{ answerPermission } as unknown as HomeActions}
    agentName={() => null} projectName={() => null} since="now" href="/threads/s"
    onOpen={onOpen} onResolved={vi.fn()} />);
  expect(screen.queryByRole("button", { name: "home.allow" })).toBeNull();
  expect(screen.queryByRole("button", { name: "home.deny" })).toBeNull();
  // Below Start here a row carries no Open button; its title is the way in.
  expect(screen.queryByRole("button", { name: "home.open_thread" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("link", { name: "Migrate billing" }));
  expect(onOpen).toHaveBeenCalledOnce();
  expect(answerPermission).not.toHaveBeenCalled();
});

it("keeps Start available after a network failure and prevents duplicate submissions", async () => {
  const { ReadyTask } = await import("../src/components/home/HomePlanningPanels");
  const task = { id: "ready", title: "Ready work", priority: "high" } as import("../src/types").RelayTaskListItem;
  let finish!: (value: import("../src/types").StartTaskResponse) => void;
  const pending = new Promise<import("../src/types").StartTaskResponse>(resolve => { finish = resolve; });
  const onStart = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockReturnValueOnce(pending);
  const props = { task, href: "/tasks/ready", onOpen: vi.fn(), onStart };
  const { rerender } = render(<ReadyTask {...props} />);
  const user = userEvent.setup();
  const start = screen.getByRole("button", { name: "home.plan.start" }) as HTMLButtonElement;
  await user.click(start);
  expect(screen.getByRole("status").textContent).toContain("home.plan.start_error");
  expect(start.disabled).toBe(false);
  await user.dblClick(start);
  expect(onStart).toHaveBeenCalledTimes(2);
  expect(start.disabled).toBe(true);
  const { act } = await import("@testing-library/react");
  await act(async () => { finish({ task, session: null, dispatch: {state: "queued"} } as import("../src/types").StartTaskResponse); });
  expect(screen.getByRole("status").textContent).toContain("home.plan.start_queued");
  expect(start.disabled).toBe(true);
  expect(start.textContent).toBe("backlog.statuses.queued");
  expect(screen.queryByRole("button", { name: "home.plan.start" })).toBeNull();
  rerender(<ReadyTask {...props} task={{ ...task }} />);
  await user.click(screen.getByRole("button", { name: "backlog.statuses.queued" }));
  expect(onStart).toHaveBeenCalledTimes(2);
});

it("shows an accepted dispatch result instead of Start", async () => {
  const { ReadyTask } = await import("../src/components/home/HomePlanningPanels");
  const task = { id: "ready", title: "Ready work", priority: "high" } as import("../src/types").RelayTaskListItem;
  const onStart = vi.fn().mockResolvedValue({ task, session: null, dispatch: { state: "started", message: "Dispatch details" } });
  render(<ReadyTask task={task} href="/tasks/ready" onOpen={vi.fn()} onStart={onStart} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "home.plan.start" }));
  expect((screen.getByRole("button", { name: "home.plan.start_started" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toContain("Dispatch details");
  expect(screen.queryByRole("button", { name: "home.plan.start" })).toBeNull();
});

it("keeps Start available when Relay refuses dispatch and the Task is still ready", async () => {
  const { ReadyTask } = await import("../src/components/home/HomePlanningPanels");
  const task = { id: "ready", title: "Ready work", priority: "high", status: "assigned" } as import("../src/types").RelayTaskListItem;
  const onStart = vi.fn().mockResolvedValue({ task, session: null, dispatch: { state: "rejected", message: "Computer unavailable" } });
  render(<ReadyTask task={task} href="/tasks/ready" onOpen={vi.fn()} onStart={onStart} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "home.plan.start" }));
  expect(screen.getByRole("status").textContent).toContain("Computer unavailable");
  await user.click(screen.getByRole("button", { name: "home.plan.start" }));
  expect(onStart).toHaveBeenCalledTimes(2);
});

it("shows live runs before the next question and keeps the attention link on the question", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  const nowIso = new Date().toISOString();
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const user: CurrentUser = { id: "u", userId: "u", username: "fei", displayName: "Fei", role: "user" };
  const session = {
    id: "s-live",
    title: "Deploy release",
    ownerUserId: "u",
    status: "running",
    execution: { phase: "running" },
    updatedAt: nowIso,
  } as unknown as RelaySession;
  const node = {
    id: "node-1",
    userId: "u",
    computerId: "device:u:mac",
    displayName: "build-mac",
    status: "ready",
    online: true,
    stale: false,
    agents: { claude: "ready" },
    activeRuns: [{ commandId: "c1", sessionId: "s-live", runId: "r1", agent: "claude", taskGoal: "Deploy", startedAt: nowIso }],
    queuedCommandCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  } as unknown as DaemonNodeMonitorRecord;
  const item = {
    kind: "wait",
    key: "task:t-wait",
    stamp: nowIso,
    tier: "needs_you",
    since: nowIso,
    task: { id: "t-wait", title: "Confirm migration" },
    awaiting: { kind: "question", questionId: "q1", sessionId: "s-wait", text: "Proceed?", options: [], notes: [], resumable: true },
  } as unknown as HomeItem;
  const dueTask = {
    id: "t-due",
    number: 12,
    title: "Prepare release notes",
    priority: "normal",
    status: "assigned",
    isRoutine: false,
    ownerUserId: "u",
    dueDate: tomorrow,
    linkedSessionIds: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  } as unknown as RelayTaskListItem;

  const onNew = vi.fn();
  const home = (sessions: RelaySession[], nodes: DaemonNodeMonitorRecord[]) => (
    <QueryClientProvider client={client}>
      <DialogProvider>
        <HomePage
          user={user}
          userId="u"
          setUser={vi.fn()}
          items={[item]}
          needsYou={1}
          dataStatus="ready"
          setupProgress={null}
          onOpenOnboarding={vi.fn()}
          onNew={onNew}
          onRefresh={vi.fn()}
          onOpenRoutineRecord={vi.fn()}
          tasks={[dueTask]}
          sessions={sessions}
          projects={[]}
          nodes={nodes}
          onOpenThread={vi.fn()}
          onOpenTaskRecord={vi.fn()}
        />
      </DialogProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(home([session], [node]));

  const runningRegion = screen.getByRole("region", { name: "home.running_now" });
  const queueRegion = screen.getByRole("region", { name: "home.up_next" });
  expect(queueRegion.textContent).toContain("Confirm migration");
  expect(screen.getByRole("link", { name: "home.brief.needs" }).getAttribute("href")).toBe(`#${queueRegion.id}`);
  expect(runningRegion.compareDocumentPosition(queueRegion) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );

  const statuses = Array.from(document.querySelectorAll(".home-brief-status")).map((el) => el.textContent);
  expect(statuses).toEqual(["home.brief.running", "home.brief.needs"]);

  expect(screen.queryByRole("navigation", { name: "home.plan.jump_to" })).toBeNull();
  expect(document.getElementById("home-upcoming-title")).toBeTruthy();
  expect(document.getElementById("home-ready-title")).toBeNull();
  expect(document.querySelectorAll(".home-context > .home-card")).toHaveLength(1);
  expect(document.querySelector(".home-runtime-options")).toBeNull();

  const userActor = userEvent.setup();
  await userActor.click(screen.getByRole("button", { name: "home.new" }));
  expect(onNew).toHaveBeenCalledTimes(1);

  const workTab = screen.getByRole("tab", { name: "home.work" });
  const usageTab = screen.getByRole("tab", { name: "home.stats.title" });
  expect(workTab.getAttribute("aria-selected")).toBe("true");
  expect(usageTab.getAttribute("aria-selected")).toBe("false");
  const panelFor = (tab: HTMLElement) => document.getElementById(tab.getAttribute("aria-controls")!)!;
  expect(panelFor(usageTab).hidden).toBe(true);
  expect(panelFor(workTab).hidden).toBe(false);
  workTab.focus();
  await userActor.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(usageTab);
  expect(panelFor(usageTab).hidden).toBe(false);
  expect(panelFor(workTab).hidden).toBe(true);
  expect(usageTab.tabIndex).toBe(0);
  expect(workTab.tabIndex).toBe(-1);
  expect(usageTab.getAttribute("aria-selected")).toBe("true");
  expect(Array.from(document.querySelectorAll(".home-stats-strip .home-stat-label"), el => el.textContent)).toEqual([
    "home.stats.tokens", "home.stats.agent_runs", "home.stats.tasks_completed", "home.stats.conversations",
  ]);
  await userActor.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(workTab);
  expect(workTab.getAttribute("aria-selected")).toBe("true");
  rerender(home([], [{ ...node, activeRuns: [] }]));
  expect(screen.queryByRole("region", { name: "home.running_now" })).toBeNull();
  expect(screen.queryByText("home.no_running")).toBeNull();
  expect(screen.queryByRole("region", { name: "home.decision" })).toBeNull();
  expect(screen.getByRole("region", { name: "home.up_next" }).textContent).toContain("Confirm migration");
  expect(document.querySelector(".home-slot-queue")?.firstElementChild).toBe(
    screen.getByRole("region", { name: "home.up_next" }),
  );
  expect(document.querySelector(".home-brief")?.textContent).not.toContain("home.brief.running");

  rerender(home([session], [node]));
  expect(screen.getByRole("region", { name: "home.running_now" }).compareDocumentPosition(
    screen.getByRole("region", { name: "home.up_next" }),
  ) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  client.clear();
});

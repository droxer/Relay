import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { HandoffRecordCard } from "../src/components/HandoffRecordCard";
import type { HandoffRecord, HandoffRecordClaims } from "../src/lib/handoffRecord";
import type { RelaySession } from "../src/types";

const api = vi.hoisted(() => ({
  snapshot: vi.fn(),
  live: vi.fn(),
}));
vi.mock("../src/api", () => ({
  getThreadHandoffRecord: api.snapshot,
  getThreadHandoffRecordLive: api.live,
}));

beforeEach(() => {
  api.snapshot.mockReset();
  api.live.mockReset();
});

const NOTES_PATH = ".relay/threads/thread-1/HANDOFF.md";
const CHECKPOINT_PATH = ".relay/threads/thread-1/HANDOFF.json";

function claims(overrides: Partial<HandoffRecordClaims> = {}): HandoffRecordClaims {
  return {
    assignmentId: "a2",
    completed: ["API implemented"],
    pending: ["Failure tests"],
    blockers: ["Missing fixture"],
    failedApproaches: [],
    verification: ["unit tests passed"],
    nextAction: "Add failure tests",
    ...overrides,
  };
}

function record(overrides: Partial<HandoffRecord> = {}): HandoffRecord {
  return {
    sessionId: "thread-1",
    scope: "thread",
    recordsId: "thread-1",
    paths: { notes: [NOTES_PATH], checkpoint: [CHECKPOINT_PATH] },
    notes: {
      status: "recorded",
      path: NOTES_PATH,
      artifactId: "art-notes",
      runId: "run-1",
      sha256: "sha-notes",
      content: "# Handoff\nNext: add failure tests",
    },
    checkpoint: {
      status: "recorded",
      path: CHECKPOINT_PATH,
      artifactId: "art-checkpoint",
      runId: "run-1",
      sha256: "sha-checkpoint",
      content: JSON.stringify(claims()),
      claims: claims(),
    },
    latestRun: { id: "run-2", assignmentId: "a2", agentId: "agent-x", status: "completed" },
    live: null,
    ...overrides,
  };
}

function session(overrides: Partial<RelaySession> = {}): RelaySession {
  return {
    id: "thread-1",
    ownerUserId: "alice",
    agentRuns: [
      { id: "run-1", agent: "codex", logicalAgentId: "agent-x", status: "completed" },
      { id: "run-2", agent: "codex", logicalAgentId: "agent-x", status: "completed" },
    ],
    ...overrides,
  } as unknown as RelaySession;
}

function renderCard(props: Partial<React.ComponentProps<typeof HandoffRecordCard>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSubmitUpdate = props.onSubmitUpdate ?? vi.fn().mockResolvedValue(true);
  const view = render(
    <QueryClientProvider client={client}>
      <HandoffRecordCard
        session={props.session ?? session()}
        agentNames={props.agentNames ?? { "agent-x": "Gauss" }}
        readOnly={props.readOnly}
        running={props.running}
        onSubmitUpdate={onSubmitUpdate}
        submitError={props.submitError}
      />
    </QueryClientProvider>,
  );
  return { ...view, onSubmitUpdate };
}

it("expands into done, pending, blockers and the next step, and shows the raw files", async () => {
  api.snapshot.mockResolvedValue(record());
  renderCard();

  expect(await screen.findByText("API implemented")).toBeTruthy();
  const summary = screen.getByText("handoff_record.summary").closest("summary")!;
  expect(summary.parentElement?.getAttribute("open")).toBeNull();
  fireEvent.click(summary);
  expect(summary.parentElement?.getAttribute("open")).not.toBeNull();

  expect(screen.getByText("Failure tests")).toBeTruthy();
  expect(screen.getByText("Missing fixture")).toBeTruthy();
  expect(screen.getByText("handoff_record.next_action")).toBeTruthy();
  expect(screen.getByText("handoff_record.source_snapshot")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "handoff_record.raw_notes" }));
  expect(screen.getByText(/# Handoff/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.raw_checkpoint" }));
  expect(screen.getByText(/"assignmentId":"a2"/)).toBeTruthy();
});

it("says a missing record is missing instead of showing an empty one", async () => {
  api.snapshot.mockResolvedValue(record({
    notes: { status: "missing", content: null },
    checkpoint: { status: "missing", content: null },
  }));
  renderCard();

  expect(await screen.findByText("handoff_record.missing")).toBeTruthy();
  expect(screen.queryByText("handoff_record.section_completed")).toBeNull();
});

it("keeps stale JSON readable without marking current Markdown stale", async () => {
  api.snapshot.mockResolvedValue(record({
    checkpoint: {
      status: "stale",
      path: CHECKPOINT_PATH,
      sha256: "sha-checkpoint",
      content: JSON.stringify(claims()),
      claims: null,
    },
  }));
  renderCard();

  await screen.findByRole("button", { name: "handoff_record.raw_checkpoint" });
  expect(screen.queryByText("handoff_record.stale")).toBeNull();
  expect(screen.queryByText("API implemented")).toBeNull();
  // The bytes stay readable; only the claims are withheld.
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.raw_checkpoint" }));
  expect(screen.getByText(/"assignmentId":"a2"/)).toBeTruthy();
});

it("treats Markdown alone as a complete record", async () => {
  api.snapshot.mockResolvedValue(record({
    checkpoint: { status: "missing", content: null },
  }));
  renderCard();

  await waitFor(() => expect((screen.getByRole("button", { name: "handoff_record.update" }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByText("handoff_record.partial")).toBeNull();
  expect(screen.queryByText("handoff_record.raw_checkpoint")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.raw_notes" }));
  expect(screen.getByText(/# Handoff/)).toBeTruthy();
  expect(screen.queryByText("handoff_record.section_completed")).toBeNull();
});

it("reports a Markdown change without needing JSON claims", async () => {
  const notesOnly = record({ checkpoint: { status: "missing", content: null } });
  api.snapshot.mockResolvedValue(notesOnly);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <HandoffRecordCard session={session()} onSubmitUpdate={vi.fn().mockResolvedValue(true)} />
    </QueryClientProvider>,
  );
  const update = screen.getByRole("button", { name: "handoff_record.update" }) as HTMLButtonElement;
  await waitFor(() => expect(update.disabled).toBe(false));
  fireEvent.click(update);
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update_submit" }));
  await screen.findByText("handoff_record.change_none");
  api.snapshot.mockResolvedValue({
    ...notesOnly, notes: { ...notesOnly.notes, sha256: "updated", content: "Tests passed" },
  });
  await client.invalidateQueries({ queryKey: ["thread-handoff-record"] });
  expect(await screen.findByText("handoff_record.change_notes")).toBeTruthy();
  expect(screen.queryByText("handoff_record.change_none")).toBeNull();
});

it("names a failed read and never reports a record it did not read", async () => {
  api.snapshot.mockRejectedValue(new Error("network down"));
  renderCard();

  expect(await screen.findByText("handoff_record.load_failed")).toBeTruthy();
  expect(screen.queryByText("handoff_record.missing")).toBeNull();
  expect(screen.queryByText("handoff_record.source_live")).toBeNull();
});

it("keeps a snapshot and a live read apart, and reports a live failure", async () => {
  api.snapshot.mockResolvedValue(record());
  api.live.mockResolvedValue(record({
    live: {
      status: "ok",
      notes: { status: "recorded", path: NOTES_PATH, content: "# Live file" },
      checkpoint: null,
    },
  }));
  renderCard();

  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.live_read" }));
  expect(await screen.findByText(/# Live file/)).toBeTruthy();
  expect(screen.getAllByText("handoff_record.source_live").length).toBeGreaterThan(0);

  api.live.mockRejectedValue(new Error("computer offline"));
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.live_read" }));
  expect(await screen.findByText("handoff_record.live_failed")).toBeTruthy();
  expect(screen.queryByText(/# Live file/)).toBeNull();
});

it("reports a live read the Computer refused instead of an empty record", async () => {
  api.snapshot.mockResolvedValue(record());
  api.live.mockResolvedValue(record({
    live: { status: "offline", notes: null, checkpoint: null },
  }));
  renderCard();

  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.live_read" }));

  expect(await screen.findByText("handoff_record.live_failed")).toBeTruthy();
  expect(screen.queryByText("handoff_record.live_missing")).toBeNull();
  expect(screen.getByText("handoff_record.source_snapshot")).toBeTruthy();
});

it("submits an editable update request to the record's owner and reports a request, not a save", async () => {
  api.snapshot.mockResolvedValue(record());
  const { onSubmitUpdate } = renderCard();

  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update" }));
  const draft = screen.getByLabelText("handoff_record.request_label") as HTMLTextAreaElement;
  expect(draft.value).toContain("handoff_record.request_intro");
  expect(draft.value).toContain(NOTES_PATH);
  expect(draft.value).not.toContain(CHECKPOINT_PATH);

  fireEvent.change(draft, { target: { value: "Record: tests pass, next step is release" } });
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update_submit" }));

  await waitFor(() => expect(onSubmitUpdate).toHaveBeenCalledWith(
    "Record: tests pass, next step is release",
    ["agent-x"],
  ));
  expect(await screen.findByText("handoff_record.request_submitted")).toBeTruthy();
  expect(screen.getByText("handoff_record.change_none")).toBeTruthy();
  expect(screen.queryByText("handoff_record.request_failed")).toBeNull();
});

it("summarizes what changed once a later read shows a different record", async () => {
  api.snapshot.mockResolvedValue(record());
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSubmitUpdate = vi.fn().mockResolvedValue(true);
  render(
    <QueryClientProvider client={client}>
      <HandoffRecordCard session={session()} agentNames={{ "agent-x": "Gauss" }} onSubmitUpdate={onSubmitUpdate} />
    </QueryClientProvider>,
  );

  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update" }));
  fireEvent.change(screen.getByLabelText("handoff_record.request_label"), { target: { value: "Update it" } });
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update_submit" }));
  await waitFor(() => expect(onSubmitUpdate).toHaveBeenCalled());
  expect(screen.getByText("handoff_record.change_none")).toBeTruthy();

  api.snapshot.mockResolvedValue(record({
    notes: { ...record().notes, sha256: "sha-notes-2" },
    checkpoint: {
      ...record().checkpoint,
      sha256: "sha-checkpoint-2",
      claims: claims({ completed: ["API implemented", "Failure tests"], pending: [], nextAction: "Release" }),
    },
  }));
  await client.invalidateQueries({ queryKey: ["thread-handoff-record"] });

  await waitFor(() => expect(screen.getAllByText("handoff_record.change_item").length).toBeGreaterThan(0));
  expect(screen.queryByText("handoff_record.change_none")).toBeNull();
});

it("keeps the draft when the queue refuses the request", async () => {
  api.snapshot.mockResolvedValue(record());
  const { onSubmitUpdate } = renderCard({ onSubmitUpdate: vi.fn().mockResolvedValue(false), submitError: "queue.errors.changed" });

  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update" }));
  const draft = screen.getByLabelText("handoff_record.request_label") as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: "Keep this text" } });
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update_submit" }));

  expect(await screen.findByText(/handoff_record.request_failed/)).toBeTruthy();
  expect((screen.getByLabelText("handoff_record.request_label") as HTMLTextAreaElement).value).toBe("Keep this text");
  expect(onSubmitUpdate).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("handoff_record.request_submitted")).toBeNull();
});

it("offers no update request on a read-only thread", async () => {
  api.snapshot.mockResolvedValue(record());
  renderCard({ readOnly: true });

  await screen.findByText("API implemented");
  const open = screen.getByRole("button", { name: "handoff_record.update" });
  expect((open as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(open);
  expect(screen.queryByLabelText("handoff_record.request_label")).toBeNull();
});

it("refuses to guess an owner when no run names a logical agent", async () => {
  api.snapshot.mockResolvedValue(record());
  const { onSubmitUpdate } = renderCard({
    session: session({ agentRuns: [{ id: "run-1", agent: "codex", status: "completed" }] as never }),
  });

  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update" }));
  expect(screen.getByText("handoff_record.request_no_owner")).toBeTruthy();
  expect((screen.getByRole("button", { name: "handoff_record.update_submit" }) as HTMLButtonElement).disabled).toBe(true);
  expect(onSubmitUpdate).not.toHaveBeenCalled();
});

it("says a request sent during a run joins the queue", async () => {
  api.snapshot.mockResolvedValue(record());
  renderCard({ running: true });

  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update" }));
  expect(screen.getByText("handoff_record.request_running")).toBeTruthy();
});

it("holds a draft back when the record changed while it was being written", async () => {
  api.snapshot.mockResolvedValue(record());
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <HandoffRecordCard session={session()} agentNames={{ "agent-x": "Gauss" }} onSubmitUpdate={vi.fn()} />
    </QueryClientProvider>,
  );

  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update" }));
  const draft = screen.getByLabelText("handoff_record.request_label");
  fireEvent.change(draft, { target: { value: "My update" } });

  api.snapshot.mockResolvedValue(record({
    notes: { ...record().notes, sha256: "sha-notes-2", content: "# Handoff\nchanged" },
  }));
  await client.invalidateQueries({ queryKey: ["thread-handoff-record"] });

  expect(await screen.findByText("handoff_record.conflict")).toBeTruthy();
  expect((screen.getByRole("button", { name: "handoff_record.update_submit" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByLabelText("handoff_record.request_label") as HTMLTextAreaElement).value).toBe("My update");

  fireEvent.click(screen.getByRole("button", { name: "handoff_record.conflict_rebase" }));
  await waitFor(() => expect(
    (screen.getByRole("button", { name: "handoff_record.update_submit" }) as HTMLButtonElement).disabled,
  ).toBe(false));
});

it("reads the record of the thread it is on, and keeps an automation's scope visible", async () => {
  api.snapshot.mockResolvedValue(record());
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { rerender } = render(
    <QueryClientProvider client={client}>
      <HandoffRecordCard session={session()} agentNames={{ "agent-x": "Gauss" }} onSubmitUpdate={vi.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update" }));
  expect(screen.getByLabelText("handoff_record.request_label")).toBeTruthy();

  api.snapshot.mockResolvedValue(record({
    sessionId: "thread-2",
    scope: "automation",
    recordsId: "routine-9",
    paths: {
      notes: [".relay/threads/routine-9/HANDOFF.md"],
      checkpoint: [".relay/threads/routine-9/HANDOFF.json"],
    },
    notes: { status: "missing", content: null },
    checkpoint: { status: "missing", content: null },
  }));
  rerender(
    <QueryClientProvider client={client}>
      <HandoffRecordCard session={session({ id: "thread-2" })} agentNames={{ "agent-x": "Gauss" }} onSubmitUpdate={vi.fn()} />
    </QueryClientProvider>,
  );

  // The other thread's draft and request never carry over.
  await waitFor(() => expect(screen.queryByLabelText("handoff_record.request_label")).toBeNull());
  expect(await screen.findByText(/handoff_record.scope_automation/)).toBeTruthy();
  expect(screen.getByText("handoff_record.missing")).toBeTruthy();
  await waitFor(() => expect(api.snapshot).toHaveBeenLastCalledWith("thread-2", expect.anything()));
});

it("renders nothing for a thread that has never run", () => {
  api.snapshot.mockResolvedValue(record());
  const { container } = renderCard({ session: session({ agentRuns: [] as never }) });
  expect(container.querySelector(".handoff-record")).toBeNull();
  expect(api.snapshot).not.toHaveBeenCalled();
});

it("rechecks the snapshot at submission and preserves a conflicting edit", async () => {
  api.snapshot.mockResolvedValue(record());
  const { onSubmitUpdate } = renderCard();
  await screen.findByText("API implemented");
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update" }));
  const field = screen.getByLabelText("handoff_record.request_label") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "Keep this note" } });
  api.snapshot.mockResolvedValue(record({ notes: { ...record().notes, sha256: "new" } }));
  fireEvent.click(screen.getByRole("button", { name: "handoff_record.update_submit" }));
  expect(await screen.findByText("handoff_record.conflict")).toBeTruthy();
  expect(field.value).toBe("Keep this note");
  expect(onSubmitUpdate).not.toHaveBeenCalled();
});

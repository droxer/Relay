import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThreadRow } from "../src/components/ThreadRow";
import { ProjectDiscussionRow } from "../src/components/ProjectDiscussionRow";
import type { RelaySession } from "../src/types";

vi.unmock("@/components/ui/dialog");

const session = {
  id: "s", title: "Conversation", taskGoal: "Conversation", status: "running",
  updatedAt: "2026-11-11T00:00:00Z", agentRuns: [],
} as unknown as RelaySession;

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: coarse") }));
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function thread() {
  const onSelect = vi.fn();
  const onRename = vi.fn();
  render(<ThreadRow item={{ session }} tone="run" selected={false} now={Date.now()}
    onSelect={onSelect} onRename={onRename} onClose={vi.fn()} />);
  expect(screen.getByRole("button", { name: "thread.more_actions" })).toBeTruthy();
  return { row: screen.getByRole("button", { name: /Conversation/ }), onSelect, onRename };
}

const start = { button: 0, clientX: 10, clientY: 10, pointerId: 1, isPrimary: true };

it("opens after 450ms, consumes the release click and keeps running Threads protected", () => {
  const { row, onSelect, onRename } = thread();
  fireEvent.pointerDown(row, start);
  fireEvent.pointerMove(row, { ...start, clientX: 20 });
  act(() => vi.advanceTimersByTime(449));
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  const sheet = within(screen.getByRole("dialog", { name: session.title! }));
  fireEvent.pointerUp(row);
  fireEvent.click(row);
  expect(onSelect).not.toHaveBeenCalled();
  expect(sheet.getByText("thread.delete_blocked").hasAttribute("disabled")).toBe(true);
  fireEvent.click(sheet.getByText("thread.rename"));
  expect(onRename).toHaveBeenCalledWith(session);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("cancels on diagonal movement, scrolling or pointer cancellation and allows a short tap", () => {
  const { row, onSelect } = thread();
  for (const cancel of [
    () => fireEvent.pointerMove(row, { ...start, clientX: 18, clientY: 18 }),
    () => fireEvent.scroll(row.parentElement!),
    () => fireEvent.pointerCancel(row),
    () => fireEvent.pointerUp(row),
  ]) {
    fireEvent.pointerDown(row, start);
    cancel();
    act(() => vi.advanceTimersByTime(500));
    expect(screen.queryByRole("dialog")).toBeNull();
  }
  fireEvent.click(row);
  expect(onSelect).toHaveBeenCalledWith("s");
});

it("supports keyboard actions and disables pending discussion pins", () => {
  const pin = vi.fn();
  render(<ProjectDiscussionRow item={{ session, runCount: 0, artifactCount: 0 }} tone="run"
    now={Date.now()} onSelect={vi.fn()} onSetDiscussionPin={pin} discussionPinPending />);
  expect(screen.getByRole("button", { name: "thread.more_actions" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("button", { name: /Conversation/ }), { key: "F10", shiftKey: true });
  const button = screen.getByText("project.discussions_pin");
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button);
  expect(pin).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("dialog.cancel"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("forwards unpin and deletion with the correct discussion identity", () => {
  const onSetDiscussionPin = vi.fn();
  const onClose = vi.fn();
  const pinned = { ...session, status: "completed" as const, discussionPinned: true };
  render(<ProjectDiscussionRow item={{ session: pinned, runCount: 1, artifactCount: 0 }} tone="idle"
    now={Date.now()} onSelect={vi.fn()} onSetDiscussionPin={onSetDiscussionPin} onClose={onClose} />);
  const row = screen.getByRole("button", { name: /Conversation/ });
  expect(fireEvent.contextMenu(row)).toBe(false);
  fireEvent.click(screen.getByText("project.discussions_unpin"));
  expect(onSetDiscussionPin).toHaveBeenCalledWith("s", false);
  fireEvent.contextMenu(row);
  fireEvent.click(screen.getByText("thread.delete"));
  expect(onClose).toHaveBeenCalledWith("s", "Conversation");
});

it("leaves read-only rows free of action handlers", () => {
  render(<ThreadRow item={{ session }} tone="run" selected={false} now={Date.now()} onSelect={vi.fn()} />);
  const row = screen.getByRole("button");
  expect(fireEvent.contextMenu(row)).toBe(true);
  fireEvent.pointerDown(row, start);
  act(() => vi.advanceTimersByTime(500));
  expect(screen.queryByRole("dialog")).toBeNull();
});

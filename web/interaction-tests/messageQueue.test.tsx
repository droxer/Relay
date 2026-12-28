import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MessageQueue } from "../src/components/composer/MessageQueue";

it("edits addressed messages in place without touching the composer", () => {
  const onEdit = vi.fn();
  const onRevise = vi.fn().mockResolvedValue(false);
  render(<MessageQueue messages={[{ id: "q1", text: "@Reviewer Read this long instruction", addressAgentIds: ["a"] }]} running
    recipients={{ a: { name: "Reviewer", kind: "agent" } }} onSteer={vi.fn()} onEdit={onEdit} onRevise={onRevise} onRemove={vi.fn()} />);
  expect(screen.getByText("queue.guidance")).toBeTruthy();
  const preview = screen.getByRole("button", { name: /@Reviewer Read this long instruction/ });
  expect(preview.querySelector(".message-queue-recipient[data-agent]")).toBeTruthy();
  expect(screen.getByText("Read this long instruction")).toBeTruthy();
  fireEvent.click(screen.getByText("Reviewer"));
  expect(preview.getAttribute("aria-expanded")).toBe("true");
  expect(onEdit).not.toHaveBeenCalled();
  expect(screen.getByText("Reviewer")).toBeTruthy();
  expect(screen.getByText("Read this long instruction")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "queue.edit" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Revised" } });
  fireEvent.click(screen.getByText("queue.save"));
  expect(onRevise).toHaveBeenCalledWith("q1", "Revised", 0);
  expect(onEdit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("queue.cancel"));
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("marks uncertain messages and only retries the selected one", () => {
  const onSteer = vi.fn();
  render(<MessageQueue messages={[{ id: "held", text: "Check once", deliveryUnknown: true }]} paused running
    onSteer={onSteer} onEdit={vi.fn()} onRemove={vi.fn()} />);
  expect(screen.getByText("queue.uncertain")).toBeTruthy();
  expect(screen.queryByText("queue.resume")).toBeNull();
  fireEvent.click(screen.getByText("queue.retry"));
  expect(onSteer).toHaveBeenCalledWith("held");
});

it("offers undo even when the last queued message was removed", () => {
  const undo = vi.fn();
  render(<MessageQueue messages={[]} running={false} removedAt={new Date().toISOString()} onUndo={undo}
    onSteer={vi.fn()} onEdit={vi.fn()} onRemove={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "queue.undo" }));
  expect(undo).toHaveBeenCalledOnce();
});

it("keeps all row actions keyboard reachable and exposes pause, sending and error states", () => {
  const steer = vi.fn(); const remove = vi.fn(); const resume = vi.fn();
  const props = { messages: [{ id: "q", text: "First" }, { id: "q2", text: "Second", addressTeamId: "missing" }],
    running: false, paused: true, error: "Localized failure", onResume: resume, onSteer: steer, onEdit: vi.fn(), onRemove: remove };
  const view = render(<MessageQueue {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "queue.resume" }));
  expect(resume).toHaveBeenCalledOnce();
  fireEvent.click(screen.getAllByRole("button", { name: "queue.send_item" })[0]);
  expect(steer).toHaveBeenCalledWith("q");
  fireEvent.click(screen.getAllByRole("button", { name: "queue.remove_item" })[0]);
  expect(remove).toHaveBeenCalledWith("q");
  const preview = screen.getByRole("button", { name: /First/ });
  fireEvent.click(preview); fireEvent.click(preview);
  expect(preview.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("alert").textContent).toBe("Localized failure");
  expect(screen.getByText("queue.recipient_unavailable")).toBeTruthy();
  view.rerender(<MessageQueue {...props} paused={false} waiting sending="q" />);
  expect(screen.getByRole("status").textContent).toBe("queue.sending");
  view.rerender(<MessageQueue {...props} paused={false} waiting />);
  expect(screen.getByRole("status").textContent).toBe("queue.waiting");
  view.rerender(<MessageQueue {...props} messages={[]} error={null} />);
  expect(screen.queryByRole("region")).toBeNull();
});

it("keeps a paused group follow-up queued without offering to interrupt", () => {
  const remove = vi.fn();
  render(<MessageQueue messages={[{ id: "q", text: "@Sam Mobile first", addressAgentIds: ["a", "b"] }]} running chat discussionPaused
    recipients={{ a: { name: "Ada", kind: "agent" }, b: { name: "Sam", kind: "agent" } }}
    onSteer={vi.fn()} onEdit={vi.fn()} onRemove={remove} />);
  expect(screen.getByText("deliberation.on_resume")).toBeTruthy();
  expect(screen.queryByText("queue.guidance")).toBeNull();
  expect(screen.queryByText("queue.steer")).toBeNull();
  fireEvent.click(screen.getByText("@Sam Mobile first"));
  expect(screen.getByText("Ada")).toBeTruthy();
  expect(screen.getByText("Sam")).toBeTruthy();
  fireEvent.click(screen.getByText("queue.remove"));
  expect(remove).toHaveBeenCalledWith("q");
});

it("expands a folded queue when a row fails and retries that row only", () => {
  const onSteer = vi.fn();
  const props = { messages: [{ id: "first", text: "First" }, { id: "second", text: "Second" }],
    running: true, onSteer, onEdit: vi.fn(), onRemove: vi.fn() };
  const view = render(<MessageQueue {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "queue.saved" }));
  expect(screen.queryByRole("list")).toBeNull();
  view.rerender(<MessageQueue {...props} paused failed="first" />);
  expect(screen.getByRole("list")).toBeTruthy();
  fireEvent.click(screen.getByText("queue.retry"));
  expect(onSteer).toHaveBeenCalledWith("first");
  view.rerender(<MessageQueue {...props} sending="first" />);
  expect(screen.getByText("composer.sending").closest("li")?.textContent).toContain("First");
  expect(screen.queryByText("queue.failed")).toBeNull();
});

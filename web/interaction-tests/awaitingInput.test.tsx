import { createRef } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AwaitingInputPrompt } from "../src/components/AwaitingInputPrompt";
import { Composer, type ComposerHandle } from "../src/components/composer/Composer";

type Waiting = Parameters<typeof AwaitingInputPrompt>[0]["waiting"];

function setup(
  onSend: (...args: unknown[]) => Promise<boolean>,
  options = ["Staging", "Production"],
  waiting: Waiting = { kind: "question", text: "Which environment?", options, notes: [] },
  onMarkDone?: () => Promise<boolean>,
  extras?: {
    withPrefill?: boolean;
    supersededNotice?: boolean;
    onDismissSuperseded?: () => void;
  },
) {
  const ref = createRef<ComposerHandle>();
  const onReply = vi.fn();
  render(<Composer
    ref={ref}
    logicalAgents={[]}
    onLogicalAgentPicked={vi.fn()}
    activeAgentDisplayName="Ada"
    selectedUser="emp"
    initializingThread={false}
    runtimeNodes={[]}
    runtimeNodeId="n1"
    selectedRuntimeNode={null}
    activeRuntimeNode={null}
    onRuntimeNodeChange={vi.fn()}
    running={false}
    onSend={onSend}
    onCancelRun={vi.fn()}
    prompt={<AwaitingInputPrompt
      waiting={waiting}
      agentName="Ada"
      supersededNotice={extras?.supersededNotice}
      onDismissSuperseded={extras?.onDismissSuperseded}
      onChoose={(reply, sendOptions) => ref.current?.send(reply, sendOptions) ?? Promise.resolve(false)}
      onPrefill={extras?.withPrefill ? (reply) => { ref.current?.setText(reply); ref.current?.focus(); } : undefined}
      onReply={onReply}
      onMarkDone={onMarkDone}
    />}
  />);
  return { ref, onReply };
}

it("allows another choice and a custom reply after dispatch rejects an answer", async () => {
  let finish!: (sent: boolean) => void;
  const onSend = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
  const { ref, onReply } = setup(onSend);
  fireEvent.click(screen.getByRole("button", { name: "Staging" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(ref.current?.getText()).toBe("Staging");
  expect((screen.getByRole("button", { name: "Production" }) as HTMLButtonElement).disabled).toBe(true);
  finish(false);
  await waitFor(() => expect((screen.getByRole("button", { name: "Production" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "awaiting.write_own" }));
  expect(onReply).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Staging" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  finish(false);
  await waitFor(() => expect((screen.getByRole("button", { name: "Production" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Production" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(3));
  expect(ref.current?.getText()).toBe("Production");
  finish(true);
});

it("sends an answer that starts with @ as plain text, not as a mention", async () => {
  const onSend = vi.fn(async () => true);
  setup(onSend, ["@Unknown deploy", "Staging"]);
  fireEvent.click(screen.getByRole("button", { name: "@Unknown deploy" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend).toHaveBeenLastCalledWith(undefined, undefined, { literal: true });
});

it("puts the box back exactly as it was when a picked answer fails", async () => {
  const onSend = vi.fn(async () => false);
  const { ref } = setup(onSend);
  fireEvent.click(screen.getByRole("button", { name: "Staging" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  await waitFor(() => expect(ref.current?.getText()).toBe(""));
  await waitFor(() => expect((screen.getByRole("button", { name: "Staging" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Actually, wait" } });
  fireEvent.click(screen.getByRole("button", { name: "Production" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(ref.current?.getText()).toBe("Actually, wait"));
});

it("unlocks the prompt when dispatch throws", async () => {
  const onSend = vi.fn(async () => { throw new Error("dispatch failed"); });
  setup(onSend);
  fireEvent.click(screen.getByRole("button", { name: "Staging" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  await waitFor(() => expect((screen.getByRole("button", { name: "Production" }) as HTMLButtonElement).disabled).toBe(false));
});

it("puts a half-typed draft back after a picked answer is sent", async () => {
  const onSend = vi.fn(async () => true);
  const { ref } = setup(onSend);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Actually, wait" } });
  fireEvent.click(screen.getByRole("button", { name: "Staging" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  await waitFor(() => expect(ref.current?.getText()).toBe("Actually, wait"));
});

it("picks an answer by its number key, but never while someone is typing", async () => {
  const onSend = vi.fn(async () => true);
  const { ref } = setup(onSend);
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "1" });
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: "2" });
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(ref.current?.getText()).toBe("Production");
});

it("leaves number keys alone while focus is on another control or a modifier is held", async () => {
  const onSend = vi.fn(async () => true);
  setup(onSend);
  const elsewhere = document.createElement("button");
  elsewhere.textContent = "Open settings";
  document.body.append(elsewhere);
  elsewhere.focus();
  fireEvent.keyDown(elsewhere, { key: "1" });
  elsewhere.blur();
  fireEvent.keyDown(document.body, { key: "1", ctrlKey: true });
  fireEvent.keyDown(document.body, { key: "1", metaKey: true });
  fireEvent.keyDown(document.body, { key: "1", altKey: true });
  elsewhere.remove();
  expect(onSend).not.toHaveBeenCalled();
  // Inside the prompt the keys are the prompt's own.
  const first = screen.getByRole("button", { name: "Staging" });
  first.focus();
  fireEvent.keyDown(first, { key: "2" });
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
});

it("announces the prompt once, after it has appeared", async () => {
  setup(vi.fn(async () => true));
  const status = screen.getByRole("status");
  expect(status.textContent).toBe("");
  await waitFor(() => expect(status.textContent).toBe("awaiting.question_title"));
});

it("folds what else held the work up behind one line under the question", () => {
  setup(vi.fn(async () => true), ["Staging", "Production"], {
    kind: "question", text: "Which environment?", options: ["Staging", "Production"],
    notes: ["A required step failed to run."],
  });
  const summary = screen.getByText("awaiting.notes_summary");
  const details = summary.closest("details");
  expect(details?.open).toBe(false);
  expect(details?.textContent).toContain("A required step failed to run.");
});

it("says what happens once a pick went through, in place of the answers", async () => {
  setup(vi.fn(async () => true));
  fireEvent.click(screen.getByRole("button", { name: "Staging" }));
  await waitFor(() => expect(screen.getByText("awaiting.sent_resume")).toBeTruthy());
  expect(screen.queryByRole("list", { name: "awaiting.choices" })).toBeNull();
  expect(screen.queryByRole("button", { name: "awaiting.write_own" })).toBeNull();
});

it("points an unreported stop at the agent's last message instead of quoting the gate", () => {
  setup(vi.fn(async () => true), [], {
    kind: "check", text: "A required step ended without reporting what it did.", options: [], notes: [], unreported: true,
  });
  expect(screen.getByRole("heading", { name: "awaiting.unreported_title" })).toBeTruthy();
  expect(screen.getByText("awaiting.unreported_text")).toBeTruthy();
  expect(screen.queryByText("A required step ended without reporting what it did.")).toBeNull();
  expect(screen.getByRole("button", { name: "awaiting.report" })).toBeTruthy();
});

const task = { id: "task_2", number: 2 } as NonNullable<Waiting["task"]>;
const unreportedCheck: Waiting = {
  kind: "check", text: "A required step ended without reporting what it did.", options: [], notes: [], unreported: true, task,
};

it("lets the person close a stopped task as done without sending the agent anything", async () => {
  const onSend = vi.fn(async () => true);
  const onMarkDone = vi.fn(async () => true);
  setup(onSend, [], unreportedCheck, onMarkDone);
  expect(screen.queryByRole("button", { name: "awaiting.choice_mark_done" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "awaiting.more" }));
  fireEvent.click(screen.getByRole("button", { name: "awaiting.choice_mark_done" }));
  await waitFor(() => expect(onMarkDone).toHaveBeenCalledOnce());
  expect(onSend).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByText("awaiting.sent_done")).toBeTruthy());
});

it("never closes the task by number key and unlocks the prompt if closing fails", async () => {
  const onMarkDone = vi.fn(async () => false);
  setup(vi.fn(async () => true), [], unreportedCheck, onMarkDone);
  fireEvent.click(screen.getByRole("button", { name: "awaiting.more" }));
  fireEvent.keyDown(document.body, { key: "1" });
  expect(onMarkDone).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "awaiting.choice_mark_done" }));
  await waitFor(() => expect(onMarkDone).toHaveBeenCalledOnce());
  await waitFor(() => expect((screen.getByRole("button", { name: "awaiting.choice_mark_done" }) as HTMLButtonElement).disabled).toBe(false));
});

it("offers mark done only for a stop on a task, never beside an agent's own answers", () => {
  const onMarkDone = vi.fn(async () => true);
  setup(vi.fn(async () => true), ["Staging", "Production"], undefined, onMarkDone);
  expect(screen.queryByRole("button", { name: "awaiting.choice_mark_done" })).toBeNull();
});

it("offers no mark done for a thread with no task", () => {
  setup(vi.fn(async () => true), [], { ...unreportedCheck, task: undefined }, vi.fn(async () => true));
  expect(screen.queryByRole("button", { name: "awaiting.choice_mark_done" })).toBeNull();
});

it("approves an approval wait in one pick and asks for changes by writing", async () => {
  const onSend = vi.fn(async () => true);
  const { onReply } = setup(onSend, [], { kind: "approval", text: null, options: [], notes: [], nextAgentId: "agt_r" });
  expect(screen.getByRole("heading", { name: "awaiting.approval_title" })).toBeTruthy();
  // Asking for changes is writing them: it opens the reply box.
  fireEvent.click(screen.getByRole("button", { name: "awaiting.request_changes" }));
  expect(onReply).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: /awaiting.choice_approve$/ }));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend).toHaveBeenLastCalledWith(undefined, undefined, { literal: true, approve: true });
  await waitFor(() => expect(screen.getByText("awaiting.sent_approval")).toBeTruthy());
  expect(screen.queryByRole("button", { name: /awaiting.choice_approve$/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "awaiting.request_changes" })).toBeNull();
});

it("renders option effects beneath question choices while sending the option label as is", async () => {
  const onSend = vi.fn(async () => true);
  setup(onSend, [], {
    kind: "question",
    text: "Choose first release scope.",
    options: ["A｜Both task types", "B｜Project tasks only"],
    optionEffects: ["Verify both project and standalone tasks.", "Standalone tasks wait for a later release."],
    notes: [],
  });
  expect(screen.getByRole("list").getAttribute("data-layout")).toBe("rows");
  const choiceA = screen.getByRole("button", { name: /A｜Both task types/ });
  expect(screen.getByText("Verify both project and standalone tasks.")).toBeTruthy();
  expect(screen.getByText("Standalone tasks wait for a later release.")).toBeTruthy();
  const effectId = choiceA.getAttribute("aria-describedby");
  expect(effectId).toBeTruthy();
  expect(document.getElementById(effectId!)?.textContent).toBe("Verify both project and standalone tasks.");
  fireEvent.click(choiceA);
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend).toHaveBeenLastCalledWith(undefined, undefined, { literal: true });
});

it("offers an expand/collapse toggle when a question quote overflows", async () => {
  const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 240 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 120 });
  try {
    setup(vi.fn(async () => true), [], {
      kind: "question",
      text: "Long background and verified facts.",
      options: ["A", "B"],
      notes: [],
    });
    const toggle = await screen.findByRole("button", { name: "awaiting.expand_question" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const collapse = await screen.findByRole("button", { name: "awaiting.collapse_question" });
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
  } finally {
    if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", originalScrollHeight);
    if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
  }
});

it("prefills a choice into the reply box for editing without sending immediately", () => {
  const onSend = vi.fn(async () => true);
  const { ref } = setup(onSend, ["Staging", "Production"], undefined, undefined, { withPrefill: true });
  expect(screen.getByRole("list").getAttribute("data-layout")).toBe("inline");
  fireEvent.click(screen.getByRole("button", { name: "awaiting.edit" }));
  const prefillButtons = screen.getAllByRole("button", { name: "awaiting.prefill_option" });
  expect(prefillButtons).toHaveLength(2);
  fireEvent.click(prefillButtons[0]);
  expect(ref.current?.getText()).toBe("Staging");
  expect(onSend).not.toHaveBeenCalled();
});

it("renders an inline superseded notice that can be dismissed", () => {
  const onDismissSuperseded = vi.fn();
  setup(vi.fn(async () => true), ["Staging", "Production"], undefined, undefined, {
    supersededNotice: true,
    onDismissSuperseded,
  });
  expect(screen.getByText("awaiting.superseded_inline")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "awaiting.dismiss_notice" }));
  expect(onDismissSuperseded).toHaveBeenCalledOnce();
});

it("offers a request for choices without inventing an answer to an open question", async () => {
  const onSend = vi.fn(async () => true);
  const { ref } = setup(onSend, []);
  fireEvent.click(screen.getByRole("button", { name: "awaiting.suggest" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(ref.current?.getText()).toBe("awaiting.suggest_reply");
});

it("uses discuss for a status request so it cannot approve or restart the task", async () => {
  const onSend = vi.fn(async () => true);
  setup(onSend, [], { ...unreportedCheck, kind: "budget", unreported: false });
  expect(screen.getByRole("button", { name: "awaiting.continue_work" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "awaiting.status" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledWith(undefined, "discuss", { literal: true }));
});

it("prepares feedback for editing without approving the work", () => {
  const onSend = vi.fn(async () => true);
  const { ref } = setup(onSend, [], { kind: "approval", text: null, options: [], notes: [] }, undefined, { withPrefill: true });
  fireEvent.click(screen.getByRole("button", { name: "awaiting.request_changes" }));
  fireEvent.click(screen.getByRole("button", { name: "awaiting.evidence" }));
  expect(ref.current?.getText()).toBe("awaiting.evidence");
  expect(onSend).not.toHaveBeenCalled();
});

it("keeps long labels on individual rows even without explanations", () => {
  setup(vi.fn(async () => true), ["仅保留与当前工作流和上游项目兼容的配置选项", "全部"]);
  expect(screen.getByRole("list").getAttribute("data-layout")).toBe("rows");
});

import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { expect, it, vi } from "vitest";
import { Composer, type ComposerHandle } from "../src/components/composer/Composer";
import { useMentionAutocomplete } from "../src/hooks/useMentionAutocomplete";
import type { MentionCandidate } from "../src/lib/mentions";
import type { AgentTeam, UserAgent } from "../src/types";

/* The live `@` wiring, end to end: the real Composer, the real
   `useMentionAutocomplete`, the real `lib/mentions` parsing. `mentionPopup.test.tsx`
   injects `matches` and so proves only the presentation half — every bug this
   file pins lived in the half it could not see. */

const CANDIDATES: MentionCandidate[] = [
  { id: "a1", displayName: "Ada", eligible: true },
  { id: "a2", displayName: "Alan", eligible: true },
];

const AGENTS = [
  { id: "a1", displayName: "Ada", executorKind: "claude", availability: "ready", placements: [], enabled: true },
  { id: "a2", displayName: "Alan", executorKind: "claude", availability: "ready", placements: [], enabled: true },
] as unknown as UserAgent[];

function setup(overrides: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const composer = (props: Partial<React.ComponentProps<typeof Composer>>) => (
    <Composer
      ref={createRef()}
      logicalAgents={AGENTS}
      activeLogicalAgentId="a1"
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
      mentionCandidates={CANDIDATES}
      onSend={vi.fn()}
      onCancelRun={vi.fn()}
      {...props}
    />
  );
  const view = render(composer(overrides));
  return {
    field: screen.getByRole("textbox") as HTMLTextAreaElement,
    rerender: (props: Partial<React.ComponentProps<typeof Composer>>) => view.rerender(composer({ ...overrides, ...props })),
  };
}

it("sends multiple mentions from the ordinary composer without a separate picker", async () => {
  const onSend = vi.fn(async () => true);
  const { field } = setup({ sessionId: "thread", onSend });
  expect(screen.queryByRole("checkbox", { name: "deliberation.enable" })).toBeNull();
  fireEvent.change(field, { target: { value: "@Ada @Alan Topic" } });
  await userEvent.click(screen.getByRole("button", { name: "composer.send" }));
  expect(onSend).toHaveBeenCalledOnce();
});

it("requires an active Workflow to start a Thread with a retired Team default", async () => {
  const onSend = vi.fn(async () => false);
  const team = { id: "crew", name: "Crew", enabled: true, members: AGENTS, memberAgentIds: ["a1", "a2"],
    leadAgentId: "a1", defaultWorkflowId: "preset:pipeline" } as AgentTeam;
  const { field, rerender } = setup({ initializingThread: true, activeTeamId: team.id, teams: [team], onSend });
  fireEvent.change(field, { target: { value: "Start with the Team" } });
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "composer.send" });
  expect(send.disabled).toBe(true);
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();
  expect(screen.queryByRole("combobox", { name: "workflow.select_workflow" })).toBeNull();
  rerender({ teams: [{ ...team, defaultWorkflowId: "custom" }] });
  await userEvent.click(send);
  expect(onSend).toHaveBeenCalledWith(undefined, undefined, expect.any(Object));
});

it.each([
  { text: "Continue", expected: { addressAgentIds: ["a1"] } },
  { text: "@Alan Continue", expected: { addressAgentIds: ["a2"] } },
])("queues the selected target for $text", async ({ text, expected }) => {
  const onQueue = vi.fn(async () => true);
  const user = userEvent.setup();
  const { field } = setup({ running: true, onQueue });
  await user.type(field, text);
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "composer.queue_shortcut" }));
  expect(onQueue).toHaveBeenCalledWith(text, expected);
});

/** Option rows of the mention list alone — the agent picker also renders options. */
function mentionRows(): string[] {
  const list = document.querySelector(".mention-popup");
  if (!list) return [];
  return [...list.querySelectorAll('[role="option"]')].map((row) => row.textContent ?? "");
}

it("opens the list on @ and narrows it as the name is typed", async () => {
  const user = userEvent.setup();
  const { field } = setup();
  await user.click(field);
  await user.keyboard("@");
  expect(mentionRows()).toEqual(["Ada", "Alan"]);
  await user.keyboard("Al");
  expect(mentionRows()).toEqual(["Alan"]);
});

it("reopens the list when the composer is focused again after a blur", async () => {
  const user = userEvent.setup();
  const { field } = setup();
  await user.click(field);
  await user.keyboard("@A");
  expect(mentionRows()).toEqual(["Ada", "Alan"]);
  // Clicking the transcript, the agent picker, or another window blurs the
  // draft. That must hide the list, never retire the fragment: a draft the
  // author comes back to and keeps typing is still an open mention.
  act(() => field.blur());
  expect(mentionRows()).toEqual([]);
  await user.click(field);
  await user.keyboard("l");
  expect(mentionRows()).toEqual(["Alan"]);
});

it("keeps the list closed while the dismissed name is still being typed", async () => {
  const user = userEvent.setup();
  const { field } = setup();
  await user.click(field);
  await user.keyboard("@A");
  await user.keyboard("{Escape}");
  expect(mentionRows()).toEqual([]);
  // Escape means "I know the name" — finishing it must not re-open the list.
  await user.keyboard("l");
  expect(mentionRows()).toEqual([]);
});

it("opens again for a fresh @ typed where a dismissed one was", async () => {
  const user = userEvent.setup();
  const { field } = setup();
  await user.click(field);
  await user.keyboard("@A");
  await user.keyboard("{Escape}");
  // Deleting the fragment ends it. The next `@` is a new mention, even at the
  // same offset, and a dismissal keyed on that offset used to bury it for the
  // rest of the draft.
  await user.keyboard("{Backspace}{Backspace}");
  expect(field.value).toBe("");
  await user.keyboard("@");
  expect(mentionRows()).toEqual(["Ada", "Alan"]);
});

it.each([
  { addressTeamId: "crew" },
  { addressAgentIds: ["a1"] },
])("keeps the selected team or Agent when queueing: %j", async (expected) => {
  const onQueue = vi.fn(async () => true);
  const team = "addressTeamId" in expected;
  const user = userEvent.setup();
  const { field } = setup({ running: true, onQueue,
    ...(team ? { activeTeamId: "crew", teams: [{ id: "crew", name: "Crew", enabled: true, members: AGENTS, leadAgentId: "a1" } as any] }
      : { projectName: "Project", projectRoomSelected: true, projectRoom: { agentIds: ["a1", "a2"], crewAgentIds: ["a1", "a2"] } as any }),
  });
  await user.type(field, "Continue");
  await user.click(screen.getByRole("button", { name: "composer.queue_shortcut" }));
  expect(onQueue).toHaveBeenCalledWith("Continue", expected);
});

it("keeps a queue submission locked when the current run finishes before acknowledgement", async () => {
  let accept!: (value: boolean) => void;
  const onQueue = vi.fn(() => new Promise<boolean>((resolve) => { accept = resolve; }));
  const onSend = vi.fn();
  const { field, rerender } = setup({ running: true, onQueue, onSend });
  fireEvent.change(field, { target: { value: "One follow-up" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onQueue).toHaveBeenCalledTimes(1);

  rerender({ running: false });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();

  await act(async () => { accept(true); });
  expect(field.value).toBe("");
});

it("keeps direct send locked until a slow request settles", async () => {
  vi.useFakeTimers();
  try {
    let reject!: (value: boolean) => void;
    const onSend = vi.fn(() => new Promise<boolean>((resolve) => { reject = resolve; }));
    const { field } = setup({ onSend });
    fireEvent.change(field, { target: { value: "One message" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await act(() => vi.advanceTimersByTimeAsync(4_001));

    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => { reject(false); });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(2);
    await act(async () => { reject(false); });
  } finally {
    vi.useRealTimers();
  }
});

it("offers the saved send separately from the next draft", async () => {
  const retry = vi.fn(async () => true);
  const onSend = vi.fn();
  const { field, rerender } = setup({
    onSend,
    messageRetry: { text: "Original message", busy: false, retry, dismiss: vi.fn() },
  });
  expect(screen.getByText("Original message").textContent).toBe("Original message");
  fireEvent.change(field, { target: { value: "New draft" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "composer.retry_send" }));
  expect(retry).toHaveBeenCalledTimes(1);
  rerender({ messageRetry: null });
  expect(field.value).toBe("New draft");
});

it("shows an inline notice when a leading @mention blocks sending", () => {
  const { field } = setup();
  fireEvent.change(field, { target: { value: "@Ghost check this" } });
  const notice = screen.getByRole("status");
  expect(notice.textContent).toContain("composer.mention_blocked");

  fireEvent.change(field, { target: { value: "@Ada check this" } });
  expect(screen.queryByRole("status")).toBeNull();
});

it("keeps the selected names without a discussion count in a goal draft", () => {
  const { field } = setup();
  fireEvent.change(field, { target: { value: "/goal @Ada @Alan review this" } });
  expect(field.getAttribute("aria-label")).not.toBe("deliberation.message");
  const picker = screen.getByRole("combobox", { name: /Ada.*Alan/ });
  expect(picker.textContent).not.toContain("deliberation.audience");
  expect(Array.from(document.querySelectorAll(".composer-goal-token")).map(el => el.textContent)).toEqual(["/goal"]);
  expect(field.closest(".composer-textarea-wrap")?.hasAttribute("data-mention-ink")).toBe(true);

  fireEvent.change(field, { target: { value: "\\goal @Ada review this" } });
  expect(document.querySelectorAll(".composer-goal-token").length).toBe(0);
});

it("names the group in the input and exposes the roster from the picker", () => {
  const { field } = setup();
  fireEvent.change(field, { target: { value: "@Ada @Alan review this" } });
  expect(field.getAttribute("aria-label")).toBe("deliberation.message");
  expect(screen.getByRole("combobox", { name: "deliberation.audience" }).textContent).toContain("Alan");

  fireEvent.change(field, { target: { value: "@Ada review this" } });
  expect(screen.queryByRole("combobox", { name: "deliberation.audience" })).toBeNull();
});

it("continues an idle group unless the user addresses someone explicitly", async () => {
  const onSend = vi.fn(async () => false);
  const { field } = setup({
    sessionId: "thread", onSend,
    groupChat: { roundId: "round", assignments: [{ agentId: "a1" }, { agentId: "a2" }] },
  });
  fireEvent.change(field, { target: { value: "Any other ideas?" } });
  expect(screen.getByRole("combobox", { name: "deliberation.audience" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "composer.send" }));
  expect(onSend).toHaveBeenCalledWith(undefined, undefined, { replyToRoundId: "round" });
  fireEvent.change(field, { target: { value: "@Alan any concerns?" } });
  expect(screen.queryByRole("combobox", { name: "deliberation.audience" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "composer.send" }));
  expect(onSend).toHaveBeenLastCalledWith(undefined, undefined, {});
});

it("enables typographic mention ink for parsed mentions and pauses it during IME composition", () => {
  const { field } = setup();
  const wrap = field.closest(".composer-textarea-wrap");
  expect(wrap?.hasAttribute("data-mention-ink")).toBe(false);

  fireEvent.change(field, { target: { value: "@Ada hello" } });
  expect(wrap?.hasAttribute("data-mention-ink")).toBe(true);

  fireEvent.compositionStart(field);
  expect(wrap?.hasAttribute("data-mention-ink")).toBe(false);

  fireEvent.compositionEnd(field);
  expect(wrap?.hasAttribute("data-mention-ink")).toBe(true);
});

it.each(["delegate", "handoff"] as const)("sends a single @ %s action and keeps a rejected draft", async kind => {
  const onSend = vi.fn(async () => false);
  const { field } = setup({ sessionId: "s", requesterId: "a1", onSend });
  const wrap = field.closest(".composer-input-wrap");
  fireEvent.change(field, { target: { value: "@Alan check" } });
  expect(wrap?.hasAttribute("data-mention-action")).toBe(false);
  await userEvent.click(await screen.findByRole("button", { name: "delegation.action_" + kind }));
  expect(wrap?.getAttribute("data-mention-action")).toBe(kind);
  expect(wrap?.querySelector(".mention-route-pill")?.textContent).toBe(
    kind === "delegate" ? "Alan ⇄ Ada" : "Ada → Alan",
  );
  const chipLabel = kind === "delegate" ? "delegation.return_to" : "delegation.no_return";
  expect((await screen.findByText(chipLabel)).textContent).toBe(chipLabel);
  expect(wrap?.querySelector(`[data-mention-send="${kind}"]`)?.textContent).toBe(
    "delegation.action_" + kind,
  );
  await userEvent.keyboard("{Enter}");
  expect(onSend).toHaveBeenCalledWith(undefined, undefined, {
    mentionAction: { kind, targetId: "a2", requesterId: "a1", sessionId: "s" },
  });
  expect(field.value).toBe("@Alan check");
  fireEvent.change(field, { target: { value: "@Alan @Ada check" } });
  expect(screen.queryByRole("group", { name: "delegation.mode" })).toBeNull();
  expect(wrap?.hasAttribute("data-mention-action")).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: "composer.send" }));
  expect(onSend).toHaveBeenLastCalledWith(undefined, undefined, {});
});

it("does not offer delegation to a restricted target", async () => {
  const { field } = setup({ sessionId: "s", requesterId: "a1", logicalAgents: AGENTS.map(agent => ({ ...agent, delegationAgentIds: [] })) });
  fireEvent.change(field, { target: { value: "@Alan check" } });
  const delegateBtn = await screen.findByRole<HTMLButtonElement>("button", { name: "delegation.action_delegate" });
  expect(delegateBtn.disabled).toBe(true);
  expect(delegateBtn.title).toBe("delegation.target_restricted");
  expect(screen.getByRole("status").textContent).toContain("delegation.no_delegation_short");
});


it("does not offer the whole Project roster as an Agent target, including a restored room pick", async () => {
  setup({ projectName: "Project", projectRoomSelected: true,
    projectRoom: { agentIds: ["a1", "a2"], crewAgentIds: ["a1", "a2"] } });
  expect(screen.queryByText("composer.target_room")).toBeNull();
  expect(screen.queryByText("composer.project_room")).toBeNull();
  const trigger = screen.getByRole("combobox", { name: "thread.talk_to_project" });
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  await screen.findByRole("option", { name: /Ada/ });
  expect(screen.queryByRole("option", { name: /composer.project_room/ })).toBeNull();
  expect(screen.getByRole("option", { name: /Ada/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /Alan/ })).toBeTruthy();
});

it("exposes the live roster from the keyboard and queues a group follow-up", async () => {
  const user = userEvent.setup();
  const onQueue = vi.fn(async () => true);
  const { field } = setup({
    sessionId: "thread", running: true, onQueue,
    groupChat: { roundId: "r", assignments: [{ agentId: "a1" }, { agentId: "a2" }] },
  });
  const roster = screen.getByRole("button", { name: "deliberation.audience" });
  roster.focus();
  await user.keyboard("{Enter}");
  expect(screen.getAllByRole("listitem").map(item => item.textContent)).toEqual(["Ada", "Alan"]);
  await user.keyboard("{Escape}");
  await user.type(field, "Focus on mobile");
  await user.click(screen.getByRole("button", { name: "deliberation.queue" }));
  expect(onQueue).toHaveBeenCalledWith("Focus on mobile", {});
});

it("allows switching an idle group to its first Agent", async () => {
  const onLogicalAgentPicked = vi.fn();
  const { field } = setup({
    sessionId: "thread", onLogicalAgentPicked,
    groupChat: { roundId: "r", assignments: [{ agentId: "a1" }, { agentId: "a2" }] },
  });
  const user = userEvent.setup();
  screen.getByRole("combobox", { name: "deliberation.audience" }).focus();
  await user.keyboard("{ArrowDown}");
  expect(screen.getByText("deliberation.participants")).toBeTruthy();
  await user.click(await screen.findByRole("option", { name: /Ada/ }));
  expect(onLogicalAgentPicked).toHaveBeenCalledWith(AGENTS[0]);
  expect(field.getAttribute("aria-label")).toBe("composer.aria_label");
});

it("addresses a bare follow-up to the Project Bot after a consultation", async () => {
  const user = userEvent.setup();
  const onSend = vi.fn(async () => true);
  const { field } = setup({
    sessionId: "thread", onSend,
    groupChat: {
      roundId: "r", assignments: [{ agentId: "a1" }, { agentId: "a2" }],
      deliberation: { conversational: true, coordinatorAgentId: "a1" },
    },
  });
  await user.type(field, "What next?");
  await user.click(screen.getByRole("button", { name: "composer.send" }));
  expect(onSend).toHaveBeenCalledWith(undefined, "discuss", { toProjectBot: true });
});

it("continues with the original roster only when the owner chooses the group", async () => {
  const ref = createRef<ComposerHandle>();
  const onSend = vi.fn(async () => true);
  setup({
    ref, sessionId: "thread", onSend,
    groupChat: {
      roundId: "r", assignments: [{ agentId: "a1" }, { agentId: "a2" }],
      deliberation: { conversational: true, coordinatorAgentId: "a1" },
    },
  });
  act(() => ref.current?.continueDiscussion("Compare both proposals"));
  await userEvent.click(screen.getByRole("button", { name: "composer.send" }));
  expect(onSend).toHaveBeenCalledWith(undefined, undefined, { replyToRoundId: "r" });
});

it("queues a named reply only for the mentioned Agent during a consultation", async () => {
  const onQueue = vi.fn(async () => true);
  const { field } = setup({
    sessionId: "thread", running: true, onQueue,
    groupChat: {
      roundId: "r", assignments: [{ agentId: "a1" }, { agentId: "a2" }],
      deliberation: { conversational: true, coordinatorAgentId: "a1" },
    },
  });
  fireEvent.change(field, { target: { value: "@Alan What about mobile?" } });
  await userEvent.click(screen.getByRole("button", { name: "deliberation.queue" }));
  expect(onQueue).toHaveBeenCalledWith("@Alan What about mobile?", { addressAgentIds: ["a2"] });
});

it("sends now to the selected agent while Enter still queues", async () => {
  const onQueue = vi.fn(async () => true);
  const receipt = Promise.withResolvers<boolean>();
  const onSendNow = vi.fn(() => receipt.promise);
  const { field } = setup({ running: true, onQueue, onSendNow });
  fireEvent.change(field, { target: { value: "@Alan Check now" } });
  await userEvent.click(screen.getByRole("button", { name: "queue.send_now" }));
  expect(onSendNow).toHaveBeenCalledWith("@Alan Check now", { addressAgentIds: ["a2"] });
  expect(onQueue).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "composer.sending", busy: true })).toBeTruthy();
  await act(async () => { receipt.resolve(true); });
  expect(field.value).toBe("");
  await userEvent.type(field, "Later{Enter}");
  expect(onQueue).toHaveBeenCalledTimes(1);
  expect(onSendNow).toHaveBeenCalledTimes(1);
});

it("selects multiple required skills without sending and lets Escape dismiss the list", async () => {
  const api = await import("../src/api");
  const load = vi.spyOn(api, "invocableSkills").mockResolvedValue({ skills: [
    { slug: "check", description: "Check" }, { slug: "team/review", description: "Review" },
  ] });
  try {
    const onSend = vi.fn();
    const { field } = setup({ onSend });
    const user = userEvent.setup();
    await user.type(field, "$");
    await screen.findByText("team/review");
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(field.value).toBe("$");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(field.value).toBe("$team/review ");
    await user.keyboard("$ch");
    await user.click(await screen.findByText("check"));
    expect(field.value).toBe("$team/review $check ");
    await user.keyboard("$zzz");
    await screen.findByText("composer.skill_empty");
    await user.keyboard("{Escape}");
    expect(screen.queryByText("composer.skill_empty")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  } finally { load.mockRestore(); }
});

it("offers only skills shared by the addressed agents", async () => {
  const api = await import("../src/api");
  const load = vi.spyOn(api, "invocableSkills").mockImplementation(async agent => ({
    skills: (agent === "a1" ? ["review", "check"] : ["review"]).map(slug => ({ slug, description: "" })),
  }));
  try {
    const { field } = setup();
    fireEvent.change(field, { target: { value: "@Ada @Alan $" } });
    await screen.findByText("review");
    expect(mentionRows()).toEqual(["review"]);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("@Ada @Alan $review ");
  } finally { load.mockRestore(); }
});

it("supports Tab, Home, End, hover sync, and highlights leading skill tokens in the draft", async () => {
  const api = await import("../src/api");
  const load = vi.spyOn(api, "invocableSkills").mockResolvedValue({ skills: [
    { slug: "check", description: "Check" },
    { slug: "deploy-notes", description: "Notes" },
    { slug: "team/review", description: "Review" },
  ] });
  try {
    const { field } = setup();
    const user = userEvent.setup();
    await user.type(field, "@Ada $");
    await screen.findByText("team/review");
    const popup = document.querySelector('.mention-popup[data-skills]');
    expect(popup).toBeTruthy();
    const options = Array.from(popup!.querySelectorAll('[role="option"]'));
    expect(options[0].getAttribute("data-selected")).toBe("true");
    await user.keyboard("{End}");
    expect(options[2].getAttribute("data-selected")).toBe("true");
    await user.keyboard("{Home}");
    expect(options[0].getAttribute("data-selected")).toBe("true");
    fireEvent.pointerEnter(options[1]);
    expect(options[1].getAttribute("data-selected")).toBe("true");
    await user.keyboard("{Tab}");
    expect(field.value).toBe("@Ada $deploy-notes ");
    await user.keyboard("check web/src/app/page.tsx");
    const skillSpans = Array.from(document.querySelectorAll(".composer-skill-token")).map(el => el.textContent);
    expect(skillSpans).toEqual(["$deploy-notes"]);
  } finally { load.mockRestore(); }
});

it("preserves typing that arrives before the accepted mention restores its caret", () => {
  const field = document.createElement("textarea");
  const { result } = renderHook(() => useMentionAutocomplete({
    text: "@Ad", candidates: CANDIDATES, textareaRef: { current: field },
    setText: value => { field.value = value; },
  }));
  act(() => result.current.onCaretChange(3));
  const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  try {
    act(() => result.current.pick(CANDIDATES[0]));
    expect(field.value).toBe("@Ada ");
    field.value += "and";
    act(() => frame.mock.calls[0][0](0));
    expect(field.selectionStart).toBe(field.value.length);
  } finally {
    frame.mockRestore();
  }
});

it.each(["delegate", "handoff"] as const)("activates %s mode from slash command and syncs mode bar edits", async kind => {
  const onSend = vi.fn(async () => false);
  const { field } = setup({ sessionId: "s", requesterId: "a1", onSend });
  const wrap = field.closest(".composer-input-wrap");
  const other = kind === "delegate" ? "handoff" : "delegate";

  fireEvent.change(field, { target: { value: `/${kind} @Alan check patch` } });
  expect(wrap?.getAttribute("data-mention-action")).toBe(kind);
  expect(Array.from(document.querySelectorAll(`.composer-command-token[data-command="${kind}"]`)).map(el => el.textContent)).toEqual([`/${kind}`]);
  expect(wrap?.querySelector(`[data-mention-send="${kind}"]`)?.textContent).toBe(`delegation.action_${kind}`);
  field.focus();
  await userEvent.keyboard("{Enter}");
  expect(onSend).toHaveBeenCalledWith(undefined, undefined, {
    mentionAction: { kind, targetId: "a2", requesterId: "a1", sessionId: "s" },
  });
  expect(field.value).toBe(`/${kind} @Alan check patch`);

  await userEvent.click(await screen.findByRole("button", { name: `delegation.action_${other}` }));
  expect(field.value).toBe(`/${other} @Alan check patch`);
  expect(wrap?.getAttribute("data-mention-action")).toBe(other);

  await userEvent.click(await screen.findByRole("button", { name: "delegation.action_direct" }));
  expect(field.value).toBe("@Alan check patch");
  expect(wrap?.hasAttribute("data-mention-action")).toBe(false);
});

it("blocks invalid slash delegate and handoff drafts with inline notices", async () => {
  const onSend = vi.fn(async () => false);
  const { field, rerender } = setup({ sessionId: "s", requesterId: "a1", onSend });

  fireEvent.change(field, { target: { value: "/delegate check patch" } });
  expect(screen.getByRole("status").textContent).toContain("delegation.slash_target_delegate");
  expect(document.querySelector(".composer-command-token[data-warn]")).toBeTruthy();
  await userEvent.keyboard("{Enter}");
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.change(field, { target: { value: "/handoff @Ada" } });
  expect(screen.getByRole("status").textContent).toContain("delegation.slash_self_handoff");
  await userEvent.keyboard("{Enter}");
  expect(onSend).not.toHaveBeenCalled();

  fireEvent.change(field, { target: { value: "@Alan /delegate" } });
  expect(document.querySelector(".composer-mention-notice")?.textContent).toContain("delegation.slash_objective_required");
  field.focus();
  await userEvent.keyboard("{Enter}");
  expect(onSend).not.toHaveBeenCalled();

  rerender({ sessionId: undefined, requesterId: undefined, initializingThread: true });
  fireEvent.change(field, { target: { value: "/delegate @Alan check patch" } });
  expect(document.querySelector(".composer-mention-notice")?.textContent).toContain("delegation.slash_unavailable");
  field.focus();
  await userEvent.keyboard("{Enter}");
  expect(onSend).not.toHaveBeenCalled();
});

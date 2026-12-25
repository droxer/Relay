import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { SubagentTree } from "../src/components/SubagentTree";
import { AgentStream } from "../src/components/AgentStream";

// Recorded Codex shape: one `reasoning` item per step, each written as a bold
// title with an optional body. A turn used to render one collapsed row per
// item — a column of identical controls — with the `**` markers left showing.
const REASONING = [
  {
    type: "item.completed",
    item: {
      id: "r1",
      type: "reasoning",
      text: "**Installing curated skill**\n\nPreparing to run the installer with escalated permissions.",
    },
  },
  { type: "item.completed", item: { id: "r2", type: "reasoning", text: "**Switching to python3**" } },
  { type: "item.completed", item: { id: "m1", type: "agent_message", text: "已完成安装。" } },
]
  .map((event) => JSON.stringify(event))
  .join("\n");

const LIVE_REASONING = [
  JSON.stringify({ type: "item.completed", item: { id: "update", type: "agent_message", text: "我会先检查安装环境。" } }),
  ...REASONING.split("\n").slice(0, 2),
].join("\n");

function renderStream(streaming: boolean) {
  return render(
    <AgentStream
      agent="codex"
      stdout={streaming ? LIVE_REASONING : REASONING}
      stderr=""
      streaming={streaming}
      collaborations={[]}
    />,
  );
}

it("keeps original reasoning folded and shows the reply when the turn settles", async () => {
  const { container } = renderStream(false);

  const headers = screen.getAllByRole("button", { expanded: false });
  expect(headers).toHaveLength(1);
  expect(within(headers[0]!).getByText("agent_stream.original_reasoning")).toBeTruthy();
  expect(screen.getByText("已完成安装。")).toBeTruthy();
  expect(screen.queryByText("Installing curated skill")).toBeNull();
  expect(container.querySelector(".agent-thinking-body")).toBeNull();

  await userEvent.click(headers[0]!);

  const body = container.querySelector(".agent-thinking-body");
  expect(body).not.toBeNull();
  expect([...body!.querySelectorAll(".agent-thinking-title")].map((el) => el.textContent)).toEqual([
    "Installing curated skill",
    "Switching to python3",
  ]);
  // The titles are structure, not text: no `**` reaches the transcript.
  expect(container.textContent).not.toContain("**");
});

it("shows the Runtime's progress while live reasoning waits for the reader to open it", async () => {
  const { container } = renderStream(true);

  const header = screen.getByRole("button", { name: "agent_stream.thinking", expanded: false });
  expect(within(header).getByText("agent_stream.thinking")).toBeTruthy();
  expect(screen.getByText("我会先检查安装环境。")).toBeTruthy();
  expect(container.querySelector(".agent-thinking-body")).toBeNull();

  await userEvent.click(header);

  expect(screen.getByText("Switching to python3")).toBeTruthy();
  expect(container.querySelector(".agent-thinking-body")).not.toBeNull();

  await userEvent.click(header);

  expect(container.querySelector(".agent-thinking-body")).toBeNull();
});

it("switches the collapsed label from thinking to settled once the turn ends", () => {
  const { rerender } = render(
    <AgentStream
      agent="codex"
      stdout={LIVE_REASONING}
      stderr=""
      streaming
      collaborations={[]}
    />,
  );

  expect(screen.getByRole("button", { name: "agent_stream.thinking", expanded: false })).toBeTruthy();

  rerender(
    <AgentStream
      agent="codex"
      stdout={LIVE_REASONING}
      stderr=""
      streaming={false}
      collaborations={[]}
    />,
  );

  expect(screen.getByRole("button", { name: "agent_stream.original_reasoning", expanded: false })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "agent_stream.thinking" })).toBeNull();
});

it("keeps earlier reasoning folded while the reply streams and on settle", () => {
  const { container, rerender } = render(
    <AgentStream
      agent="codex"
      stdout={REASONING}
      stderr=""
      streaming
      collaborations={[]}
    />,
  );

  const thinking = container.querySelector(".agent-activity");
  expect(thinking?.classList.contains("is-live")).toBe(false);
  expect(screen.getByRole("button", { name: "agent_stream.original_reasoning", expanded: false })).toBeTruthy();
  expect(container.querySelector(".agent-thinking-body")).toBeNull();

  rerender(
    <AgentStream
      agent="codex"
      stdout={REASONING}
      stderr=""
      streaming={false}
      collaborations={[]}
    />,
  );

  expect(screen.getByRole("button", { name: "agent_stream.original_reasoning", expanded: false })).toBeTruthy();
  expect(container.querySelector(".agent-thinking-body")).toBeNull();
});

it("keeps a manually opened group through command frames and settlement", async () => {
  const stream = (stdout: string, streaming: boolean) => (
    <AgentStream agent="codex" stdout={stdout} stderr="" streaming={streaming} collaborations={[]} />
  );
  const { rerender, container } = render(stream(LIVE_REASONING, true));
  const header = screen.getByRole("button", { expanded: false });
  expect(header.querySelector(".agent-stream-live-dot")).toBeTruthy();
  await userEvent.click(header);
  const stdout = LIVE_REASONING + "\n" + JSON.stringify({
    type: "item.completed", item: { id: "cmd", type: "command_execution", command: "pwd", exit_code: 0 },
  });
  rerender(stream(stdout, true));
  expect(screen.getByRole("button", { expanded: true })).toBe(header);
  expect(header.textContent).toContain("agent_stream.running_command");
  expect(container.querySelector(".agent-command")).toBeTruthy();
  rerender(stream(stdout, false));
  expect(screen.getByRole("button", { expanded: true })).toBe(header);
  expect(header.querySelector(".agent-stream-live-dot")).toBeNull();
});

it("leaves sub-agents closed while running and respects a manual toggle on completion", async () => {
  const node = {
    threadId: "child", parentThreadId: "parent", label: "Read files", prompt: null,
    model: null, reasoningEffort: null, message: null, children: [],
  };
  const { container, rerender } = render(<SubagentTree nodes={[{ ...node, status: "running" }]} />);
  const root = container.querySelector("details")!;
  expect(root.open).toBe(false);
  expect(root.querySelector("summary")?.textContent).toContain("agent_stream.subagent_status.running 1");
  await userEvent.click(root.querySelector("summary")!);
  expect(root.querySelector("details")?.open).toBe(false);
  rerender(<SubagentTree nodes={[{ ...node, status: "completed" }]} />);
  expect(root.open).toBe(true);
  expect(root.querySelector("summary")?.textContent).toContain("agent_stream.subagent_status.completed 1");
});

import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { AgentStream } from "../src/components/AgentStream";

it.each(["allow", "allow_always", "allow_granted"] as const)("keeps the complete %s command available on its tool line", (outcome) => {
  const command = "# shared setup\n".repeat(30) + "printf '%s' 'a  b'";
  const stdout = JSON.stringify({ type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_1", name: "Bash", input: { command } },
  ] } }) + "\n";
  const { container } = render(<AgentStream
    agent="claude" stdout={stdout} stderr="" streaming={false} collaborations={[]}
    permissions={[{ id: "allow_1", toolName: "Bash", toolUseId: "toolu_1", outcome, tone: "info", label: "Allowed Bash", detail: command }]}
  />);

  expect(container.querySelector(".agent-tool")).toBeNull();
  fireEvent.click(screen.getByRole("button", { expanded: false }));
  expect(screen.getByText(`agent_stream.permission.${outcome}`).getAttribute("title")).toBe(`Allowed Bash · ${command}`);
  expect(container.querySelectorAll(".agent-tool .agent-permission-mark")).toHaveLength(1);
  expect(container.querySelectorAll(".agent-permission-line")).toHaveLength(0);
});

it("shows a denied audit on the closed live group", () => {
  const stdout = JSON.stringify({ type: "assistant", message: { content: [
    { type: "tool_use", id: "tool_1", name: "Read", input: {} },
  ] } }) + "\n";
  render(<AgentStream agent="claude" stdout={stdout} stderr="" streaming collaborations={[]}
    permissions={[{ id: "deny", toolName: "Read", toolUseId: "tool_1", outcome: "deny", tone: "warn", label: "Denied" }]}
  />);
  const header = screen.getByRole("button", { expanded: false });
  expect(header.textContent).toContain("agent_stream.denied_count");
  fireEvent.click(header);
  expect(screen.getByText("agent_stream.permission.deny")).toBeTruthy();
});

import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { AgentStream } from "../src/components/AgentStream";

const report = JSON.stringify({
  notify: true,
  summary: "项目日报已整理。",
  severity: "info",
  findings: ["远端同步未核实。", { title: "测试", reference: "CI", impact: "未验证" }],
  recommendations: ["核对部署记录。"],
});

function reply(text: string, automationRun = true, streaming = false) {
  const stdout = JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text } });
  return (
    <AgentStream automationRun={automationRun} agent="codex" stdout={stdout} stderr=""
      streaming={streaming} collaborations={[]} />
  );
}

it("shows the Automation summary, findings and recommendations without protocol fields", () => {
  const { container } = render(reply(report));
  expect(container.textContent).toContain("项目日报已整理。");
  expect(container.textContent).not.toContain('"notify"');
  expect(container.textContent).not.toContain('"severity"');
  expect([...container.querySelectorAll("strong")].map((node) => node.textContent))
    .toEqual(["agent_stream.findings", "agent_stream.recommendations"]);
  expect([...container.querySelectorAll("li")].map((node) => node.textContent))
    .toEqual(["远端同步未核实。", "测试 · CI · 未验证", "核对部署记录。"]);
});

it("omits empty report sections and handles a fenced report even when notify is false", () => {
  const { container } = render(reply('```json\n{"notify":false,"summary":"无异常","findings":[]}\n```'));
  expect(container.textContent).toBe("无异常");
});

it("preserves JSON examples outside Automation runs and unrelated JSON inside them", () => {
  const { container, rerender } = render(reply(report, false));
  expect(container.textContent).toContain('"notify"');
  rerender(reply('{"summary":"sample","notify":"example"}'));
  expect(container.textContent).toContain('"notify"');
});

it("keeps a partial report out of the live transcript until its summary is ready", () => {
  const { container, rerender } = render(reply('{"notify":true,"summary":"项目', true, true));
  expect(container.querySelector(".agent-stream-activity")).toBeTruthy();
  expect(container.textContent).not.toContain('"notify"');
  rerender(reply(report, true, true));
  expect(container.textContent).toContain("项目日报已整理。");
});

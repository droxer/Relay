import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { AgentStateBadge } from "../src/components/AgentStateBadge";

it("centers the runtime glyph in the Agent badge", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(resolve("src/styles/task-status-indicators.css"), "utf8");
  document.head.append(style);
  try {
    const runtimes = ["claude", "pi", "codex", "opencode", "antigravity", "grok"] as const;
    const { container } = render(<>{runtimes.map(agent =>
      <AgentStateBadge key={agent} agent={agent} ready />
    )}</>);
    for (const agent of runtimes) {
      const badge = container.querySelector(`[data-agent="${agent}"]`)!;
      expect(badge.querySelector("svg"), agent).toBeTruthy();
      expect(getComputedStyle(badge).display, agent).toBe("inline-grid");
      expect(getComputedStyle(badge).placeItems, agent).toBe("center");
    }
  } finally {
    style.remove();
  }
});

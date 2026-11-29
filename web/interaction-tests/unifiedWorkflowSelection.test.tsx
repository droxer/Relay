import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkflowSelect } from "../src/components/workflow/WorkflowSelect";
import { defaultWorkflowId, workflowOptions, predefinedStyle } from "../src/lib/workflowSelection";
import type { AgentTeam } from "../src/types";

const team = { id: "team", collaborationStyle: "pipeline", workflows: [
  { id: "custom", teamId: "team", projectId: "project", name: "Release", workflowSteps: [], enabled: true },
] } as AgentTeam;

it("maps old collaboration settings to predefined workflows", () => {
  expect(defaultWorkflowId(team)).toBe("preset:pipeline");
  expect(defaultWorkflowId({ ...team, defaultWorkflowId: "custom" })).toBe("custom");
  expect(predefinedStyle("preset:pipeline")).toBe("pipeline");
  expect(predefinedStyle("preset:lead_led")).toBe("lead_led");
  expect(predefinedStyle("custom")).toBeUndefined();
});

it("offers only scoped custom workflows", () => {
  expect(workflowOptions(team, "project").map(item => item.id)).toEqual([
    "custom",
  ]);
  expect(workflowOptions(team, "other").map(item => item.id)).not.toContain("custom");
  expect(workflowOptions(team).map(item => item.id)).toContain("custom");
});


it("labels an inherited retired default and filters it from the older backend catalog", async () => {
  const onChange = vi.fn();
  const oldCatalog = [...workflowOptions(team), {
    id: "preset:pipeline", kind: "predefined" as const, template: "pipeline" as const, enabled: true,
  }];
  render(<WorkflowSelect team={{ ...team, workflowOptions: oldCatalog }} value={null} onChange={onChange} inherit projectId="project" />);
  const select = screen.getByRole("combobox", { name: "workflow.select_workflow" });
  expect(select.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole("alert").textContent).toBe("workflow.workflow_retired");
  await userEvent.click(select);
  const inherit = await screen.findByRole("option", { name: "workflow.inherit_default" });
  expect(inherit.getAttribute("aria-disabled")).toBe("true");
  expect(screen.queryByRole("option", { name: /collab_style.pipeline/ })).toBeNull();
  expect(screen.queryByRole("option", { name: /collab_style\.(build_review|lead_led)/ })).toBeNull();
  await userEvent.click(screen.getByRole("option", { name: /Release/ }));
  expect(onChange).toHaveBeenCalledWith("custom");
});

it("sends a custom definition id from the same picker", async () => {
  const onChange = vi.fn();
  render(<WorkflowSelect team={team} value={null} onChange={onChange} inherit projectId="project" />);
  await userEvent.click(screen.getByRole("combobox", { name: "workflow.select_workflow" }));
  await userEvent.click(await screen.findByRole("option", { name: /Release/ }));
  expect(onChange).toHaveBeenCalledWith("custom");
});

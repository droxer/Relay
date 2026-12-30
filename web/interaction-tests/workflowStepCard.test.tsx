import { cloneElement, createElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WorkflowStepCard } from "../src/components/workflow/WorkflowStepCard";
import type { WorkflowStepDraft } from "../src/lib/workflowTeamDraft";

// Floating popups do not open under jsdom; render them inline instead.
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: any) => createElement("div", null, children),
  DropdownMenuTrigger: ({ render }: any) => cloneElement(render),
  DropdownMenuContent: ({ children }: any) => createElement("div", { role: "menu" }, children),
  DropdownMenuItem: ({ children, onClick, danger: _danger, disabled, ...props }: any) =>
    createElement("div", { ...props, role: "menuitem", "aria-disabled": disabled || undefined, onClick: disabled ? undefined : onClick }, children),
  DropdownMenuSeparator: () => null,
}));
vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: any) => createElement("div", null, children),
  SelectTrigger: ({ children, ...props }: any) => createElement("button", { type: "button", ...props }, children),
  SelectContent: ({ children }: any) => createElement("div", null, children),
  SelectGroup: ({ children }: any) => createElement("div", null, children),
  SelectItem: ({ children }: any) => createElement("div", { role: "option" }, children),
  SelectValue: ({ children }: any) => typeof children === "function" ? null : children,
}));

const step: WorkflowStepDraft = {
  id: "step-a", name: "设计一个很长很长的步骤名称 with a long English tail", agentId: "", instructions: "",
  acceptanceCriteria: "", requiresApproval: false,
};

function renderCard(overrides: Partial<Parameters<typeof WorkflowStepCard>[0]> = {}) {
  const props = {
    step, index: 1, count: 3, agents: [], expanded: true, onToggle: vi.fn(),
    onChange: vi.fn(), onMove: vi.fn(), onRemove: vi.fn(),
    ...overrides,
  };
  render(<ol><WorkflowStepCard {...props} /></ol>);
  return props;
}

it("reorders with buttons a keyboard can reach, never by drag", () => {
  const props = renderCard();
  fireEvent.click(screen.getByRole("button", { name: "workflow.move_up" }));
  fireEvent.click(screen.getByRole("button", { name: "workflow.move_down" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "workflow.move_first" }));
  expect(props.onMove.mock.calls).toEqual([[0], [2], [0]]);
});

it("omits the step actions when there is only one step", () => {
  renderCard({ index: 0, count: 1 });
  expect(screen.queryByRole("button", { name: "workflow.move_up" })).toBeNull();
  expect(screen.queryByRole("button", { name: "workflow.move_down" })).toBeNull();
  expect(screen.queryByRole("button", { name: "workflow.step_actions" })).toBeNull();
});

it("offers an independent approval flag without choosing a step type", () => {
  const props = renderCard();
  expect(screen.queryByRole("radiogroup")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(props.onChange).toHaveBeenCalledWith({ requiresApproval: true });
});

it("names each invalid field beside its control", () => {
  renderCard({ errors: { name: "required", acceptanceCriteria: "required", agentId: "not_member" } });
  expect(screen.getAllByText("workflow.error_required")).toHaveLength(2);
  expect(screen.getByText("workflow.error_not_member")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: /workflow\.step_name/ }).getAttribute("aria-invalid")).toBe("true");
});


it("lets owners add optional outputs and keeps retries off for existing steps", () => {
  const props = renderCard();
  const outputs = screen.getByRole("textbox", { name: /workflow\.step_outputs/ });
  expect(outputs.hasAttribute("required")).toBe(false);
  fireEvent.change(outputs, { target: { value: "Report" } });
  expect(props.onChange).toHaveBeenCalledWith({ expectedOutputs: "Report" });
  expect(screen.getByRole("button", { name: "workflow.max_retries" }).textContent).toBe("0");
  expect(screen.getByRole("textbox", { name: /workflow\.step_criteria/ })).toBeTruthy();
});

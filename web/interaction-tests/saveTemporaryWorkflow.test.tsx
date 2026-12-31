import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkflowRun } from "relay-core";
import { SaveTemporaryWorkflow } from "../src/components/workflow/SaveTemporaryWorkflow";

const mocks = vi.hoisted(() => ({
  save: vi.fn(), prompt: vi.fn(), announce: vi.fn(), invalidate: vi.fn(),
}));
vi.mock("../src/api-client/workflows", () => ({ saveWorkflow: mocks.save }));
vi.mock("../src/hooks/useProjectWorkflows", () => ({ useInvalidateWorkflows: () => mocks.invalidate }));
vi.mock("@/components/ui/DialogProvider", () => ({ useDialogs: () => mocks }));
beforeEach(() => vi.resetAllMocks());

const workflowSteps = [{ id: "s", name: "Ada", agentId: "a", instructions: "Test", requiresApproval: true, acceptanceCriteria: [] }];
const run = {
  status: "completed", workflowSnapshot: { id: "temporary:abc", projectId: "p", computerId: "c", workflowSteps },
} as unknown as WorkflowRun;

it("only offers saving completed temporary runs", () => {
  const view = render(<SaveTemporaryWorkflow run={{ ...run, status: "cancelled" }} />);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<SaveTemporaryWorkflow run={{ ...run, workflowSnapshot: { id: "saved", workflowSteps } }} />);
  expect(screen.queryByRole("button")).toBeNull();
});

it("keeps approvals and copies into the original project only after confirmation", async () => {
  mocks.prompt.mockResolvedValueOnce(null).mockResolvedValueOnce("  Release  ");
  mocks.save.mockResolvedValue({ workflow: { id: "new" } });
  render(<SaveTemporaryWorkflow run={run} />);
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.prompt).toHaveBeenCalledOnce());
  expect(mocks.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledWith({ workflow: { id: "new" } }));
  expect(mocks.save).toHaveBeenCalledWith({ name: "Release", projectId: "p", workflowSteps });
  expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
});

it("preserves the standalone computer and permits retry after an error", async () => {
  mocks.prompt.mockResolvedValue("Check");
  mocks.save.mockRejectedValueOnce(new Error("conflict"));
  render(<SaveTemporaryWorkflow run={{ ...run, workflowSnapshot: { id: "temporary:xyz", computerId: "c", workflowSteps } }} />);
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.announce).toHaveBeenCalled());
  expect(mocks.save).toHaveBeenCalledWith({ name: "Check", projectId: null, computerId: "c", workflowSteps });
  expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(false);
});

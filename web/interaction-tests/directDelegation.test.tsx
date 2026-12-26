import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { AgentDelegationSettings } from "../src/components/AgentDelegationSettings";
import { HandoffStatus } from "../src/components/HandoffStatus";
import { DirectDelegationCard } from "../src/components/DirectDelegationCard";
import { formatDelegationRequestDisplay } from "../src/lib/directDelegations";
import { USER_AGENTS_QUERY_KEY } from "../src/hooks/useUserAgents";
import type { UserAgent } from "../src/types";

const agents = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../src/api", () => ({ listUserAgents: agents.list, listControlPanelAgents: agents.list }));

function agent(id: string, computerId = "computer", supervisorUserId = "alice"): UserAgent {
  return { id, displayName: id.toUpperCase(), computerId, supervisorUserId, enabled: true } as UserAgent;
}
function settings(onChange = vi.fn().mockResolvedValue(undefined), selected: string[] | null = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AgentDelegationSettings agent={{...agent("a"), delegationAgentIds: selected}}
    editable onChange={onChange} /></QueryClientProvider>);
  return onChange;
}

function applySelection() {
  fireEvent.click(screen.getByRole("button", { name: "delegation.apply" }));
}

it("offers owned agents on the same Computer and preserves successive saves", async () => {
  agents.list.mockResolvedValue({ agents: [agent("a"), agent("b"), agent("c"), agent("other", "elsewhere"), agent("foreign", "computer", "bob")] });
  const save = settings();
  fireEvent.click(await screen.findByRole("checkbox", {name: "B"}));
  expect(save).not.toHaveBeenCalled();
  applySelection();
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(["b"]));
  await waitFor(() => expect(screen.queryByText("delegation.apply")).toBeNull());
  expect(screen.getByRole("checkbox", {name: "B"}).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("checkbox", {name: "C"}));
  applySelection();
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(["b", "c"]));
  expect(screen.queryByRole("checkbox", {name: "A"})).toBeNull();
  expect(screen.queryByRole("checkbox", {name: "OTHER"})).toBeNull();
  expect(screen.queryByRole("checkbox", {name: "FOREIGN"})).toBeNull();
});

it("reuses the fresh Agent roster already loaded by the shell", async () => {
  const client = new QueryClient();
  client.setQueryData([USER_AGENTS_QUERY_KEY, "alice"], { agents: [agent("b")] });
  agents.list.mockClear();
  render(<QueryClientProvider client={client}><AgentDelegationSettings agent={agent("a")} editable onChange={vi.fn()} /></QueryClientProvider>);
  expect(await screen.findByRole("checkbox", { name: "B" })).toBeTruthy();
  expect(agents.list).not.toHaveBeenCalled();
});

it("keeps a failed draft available to retry", async () => {
  agents.list.mockResolvedValue({agents: [agent("b")]});
  const save = settings(vi.fn().mockRejectedValueOnce(new Error("Permission update failed")).mockResolvedValue(undefined));
  fireEvent.click(await screen.findByRole("checkbox", {name: "B"}));
  applySelection();
  expect(await screen.findByText("Permission update failed")).toBeTruthy();
  expect(screen.getByRole("checkbox", {name: "B"}).getAttribute("aria-checked")).toBe("true");
  applySelection();
  await waitFor(() => expect(screen.queryByText("delegation.apply")).toBeNull());
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(["b"]);
});

it("lets the owner remove a target that moved or was deleted", async () => {
  agents.list.mockResolvedValue({agents: []});
  const save = settings(undefined, ["gone"]);
  fireEvent.click(await screen.findByRole("checkbox", {name: "delegation.unavailable_target"}));
  expect(screen.getByText("delegation.none")).toBeTruthy();
  applySelection();
  await waitFor(() => expect(save).toHaveBeenCalledWith([]));
});

it("renders an expandable receipt with attributed report and acceptance criteria", () => {
  render(<DirectDelegationCard names={{a: "Ada", b: "Ben"}} images={{a: "/ada.png", b: "/ben.png"}} delegation={{id: "d", requestedByAgentId: "a", targetAgentId: "b",
    requesterAssignmentId: "a1", childAssignmentId: "b1", resumeAssignmentId: "a2", objective: "Write tests",
    expectedOutputs: ["test_login.py"], acceptanceCriteria: ["Expiry is covered"], status: "returned",
    child: {workResult: {status: "blocked", evidence: [], note: "Missing fixture"}} as never }} />);
  expect(screen.getByText(/Write tests/)).toBeTruthy();
  expect(screen.getByText("Expiry is covered")).toBeTruthy();

  const summary = screen.getByText("delegation.receipt").closest("summary")!;
  expect(within(summary).getByText("Ada")).toBeTruthy();
  expect(summary.querySelector(".direct-delegation-objective")?.textContent).toBe("@Ben Missing fixture");
  expect(summary.parentElement?.hasAttribute("open")).toBe(false);
  expect(summary.querySelector("img")?.getAttribute("src")).toBe("/ada.png");
  fireEvent.click(summary);
  const reply = screen.getByRole("article", { name: "delegation.returned_report" });
  expect(within(reply).getByText("Ben")).toBeTruthy();
  expect(reply.querySelector("p")?.textContent).toBe("@Ada Missing fixture");
  expect(reply.querySelector("img")?.getAttribute("src")).toBe("/ben.png");
  expect(summary.parentElement?.getAttribute("open")).not.toBeNull();
});

it("shows returned evidence and context when expanded", () => {
  render(<DirectDelegationCard delegation={{id: "d", requestedByAgentId: "a", targetAgentId: "b",
    requesterAssignmentId: "a1", childAssignmentId: "b1", resumeAssignmentId: "a2", objective: "Write tests",
    context: "Use the existing fixtures", expectedOutputs: ["tests"], acceptanceCriteria: ["Tests pass"], status: "returned",
    child: {workResult: {status: "done", evidence: ["pytest: 8 passed"]}} as never }} />);
  expect(screen.getByText("pytest: 8 passed")).toBeTruthy();
  expect(screen.getByText("Use the existing fixtures")).toBeTruthy();
});

it("shows runtime failures when there is no returned report", () => {
  render(<DirectDelegationCard delegation={{id: "d", requestedByAgentId: "a", targetAgentId: "b",
    requesterAssignmentId: "a1", childAssignmentId: "b1", resumeAssignmentId: "a2", objective: "Write tests",
    expectedOutputs: [], acceptanceCriteria: [], status: "returned", child: {status: "failed"} as never }} />);
  expect(screen.getByText("delegation.runtime_failed")).toBeTruthy();
  expect(screen.queryByRole("article", { hidden: true })).toBeNull();
  expect(screen.queryByText("delegation.acceptance_criteria")).toBeNull();
});

it("shows queued work cleanly without an empty disclosure", () => {
  const { container } = render(<DirectDelegationCard delegation={{id: "d", requestedByAgentId: "a", targetAgentId: "b",
    requesterAssignmentId: "a1", childAssignmentId: "b1", resumeAssignmentId: "a2", objective: "Write tests",
    expectedOutputs: [], acceptanceCriteria: [], status: "queued"}} />);
  expect(screen.getByText("delegation.status.queued")).toBeTruthy();
  expect(container.querySelector("details")).toBeNull();
  expect(screen.queryByText("delegation.runtime_failed")).toBeNull();
});

it("shows an actionable empty state when no eligible agent exists", async () => {
  agents.list.mockResolvedValue({agents: []});
  settings();
  expect(await screen.findByText("delegation.no_targets")).toBeTruthy();
});

it("keeps roster failures visible without claiming that no agents exist", async () => {
  agents.list.mockRejectedValue(new Error("Network unavailable"));
  settings();
  expect(await screen.findByText("delegation.load_failed")).toBeTruthy();
  expect(screen.queryByText("delegation.no_targets")).toBeNull();
});

it("shows loading while the roster request is pending", () => {
  agents.list.mockReturnValue(new Promise(() => {}));
  settings();
  expect(screen.getByRole("status").textContent).toBe("delegation.loading");
});

it("uses the administrator roster for the agent's owner", async () => {
  agents.list.mockResolvedValue({agents: [agent("b")]});
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><AgentDelegationSettings agent={agent("a")} editable admin onChange={vi.fn()} /></QueryClientProvider>);
  expect(await screen.findByRole("checkbox", {name: "B"})).toBeTruthy();
  expect(agents.list).toHaveBeenLastCalledWith("alice", expect.any(AbortSignal));
});

it("does not offer edit controls to a read-only viewer with no grants", () => {
  const client = new QueryClient();
  const {container} = render(<QueryClientProvider client={client}><AgentDelegationSettings agent={{...agent("a"), delegationAgentIds: []}} editable={false} onChange={vi.fn()} /></QueryClientProvider>);
  expect(container.querySelector("fieldset")).toBeNull();
});

it("permits all eligible agents by default without saving a fixed list", async () => {
  agents.list.mockResolvedValue({agents: [agent("b"), agent("c")]});
  const client = new QueryClient();
  const save = vi.fn();
  render(<QueryClientProvider client={client}><AgentDelegationSettings agent={agent("a")} editable onChange={save} /></QueryClientProvider>);
  const all = screen.getByRole("checkbox", {name: "delegation.all_eligible"});
  expect(all.getAttribute("aria-checked")).toBe("true");
  expect((await screen.findByRole("checkbox", {name: "B"})).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("checkbox", {name: "C"}).getAttribute("aria-checked")).toBe("true");
  expect(save).not.toHaveBeenCalled();
});

it("can exclude one agent without revoking any grants until Apply", async () => {
  agents.list.mockResolvedValue({agents: [agent("b"), agent("c")]});
  const save = settings(undefined, null);
  const target = await screen.findByRole("checkbox", {name: "B"});
  const all = screen.getByRole("checkbox", {name: "delegation.all_eligible"});
  fireEvent.click(all);
  expect(target.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(target);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", {name: "dialog.cancel"}));
  expect(all.getAttribute("aria-checked")).toBe("true");
  expect(target.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(all);
  fireEvent.click(target);
  applySelection();
  await waitFor(() => expect(screen.queryByText("delegation.apply")).toBeNull());
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith(["c"]);
  fireEvent.click(all);
  applySelection();
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(null));
});

it("locks the draft during Apply and isolates a different agent's settings", async () => {
  agents.list.mockResolvedValue({agents: [agent("a"), agent("b"), agent("c")]});
  const client = new QueryClient();
  const save = vi.fn(() => new Promise<void>(() => {}));
  const editor = (id: string) => (
    <QueryClientProvider client={client}>
      <AgentDelegationSettings key={id} agent={{...agent(id), delegationAgentIds: []}} editable onChange={save} />
    </QueryClientProvider>
  );
  const view = render(editor("a"));
  fireEvent.click(await screen.findByRole("checkbox", {name: "B"}));
  applySelection();
  applySelection();
  expect(save).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("group").getAttribute("aria-busy")).toBe("true");
  view.rerender(editor("c"));
  expect(screen.getByRole("checkbox", {name: "B"}).getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByText("delegation.apply")).toBeNull();
});

it("prevents submitting a fixed list above the delegation limit", async () => {
  agents.list.mockResolvedValue({agents: Array.from({length: 21}, (_, i) => agent(String(i)))});
  const save = settings(undefined, null);
  const target = await screen.findByRole("checkbox", {name: "0"});
  fireEvent.click(screen.getByRole("checkbox", {name: "delegation.all_eligible"}));
  expect(screen.getByText("delegation.limit")).toBeTruthy();
  applySelection();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(target);
  applySelection();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0][0]).toHaveLength(20);
});

it("shows the returned evidence and addresses follow-up to the delegate", () => {
  const follow = vi.fn();
  render(<DirectDelegationCard names={{ a: "Ada", b: "Ben" }} onFollowUp={follow} delegation={{
    id: "d", requestedByAgentId: "a", targetAgentId: "b", requesterAssignmentId: "a1",
    childAssignmentId: "b1", resumeAssignmentId: "a2", objective: "Check login", expectedOutputs: [],
    acceptanceCriteria: [], status: "returned", child: { workResult: { status: "done", evidence: ["Login passed"] } } as never,
  }} />);
  fireEvent.click(screen.getByText("delegation.receipt"));
  fireEvent.click(screen.getByText("delegation.evidence"));
  expect(screen.getByText("Login passed")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "delegation.follow_up" }));
  expect(follow).toHaveBeenCalledWith("Ben");
});

it.each(["Ada", undefined])("puts a standalone handoff status in the body with source %s", (sourceName) => {
  render(<HandoffStatus sourceName={sourceName} handoff={{
    status: "accepted", targetId: "b", target: "Ben", note: undefined, reason: undefined,
  }} />);
  const status = screen.getByRole("status");
  expect(status.querySelector(".transfer-heading")?.textContent).toBe(sourceName ?? "Ben");
  expect(within(status).getByText("handoff.status_accepted").closest(".transcript-handoff-body")).toBeTruthy();
});

it("keeps a reason-only failure in the body and the status beside the target", () => {
  render(<HandoffStatus handoff={{
    status: "failed", targetId: "b", target: "Ben", note: undefined, reason: "Runtime offline",
  }} />);
  const status = screen.getByRole("status");
  expect(within(status).getByText("handoff.status_failed").closest(".transfer-heading")).toBeTruthy();
  expect(status.querySelector(".transcript-handoff-body")?.textContent).toBe("Runtime offline");
});

it("keeps handoff notes and failure reasons in conversational @mention style", () => {
  render(<HandoffStatus image="/ben.png" sourceName="Ada" sourceImage="/ada.png" handoff={{
    status: "failed", sourceId: "a", targetId: "b", target: "Ben", note: "Verify expiry", reason: "Runtime offline",
  }} />);
  const status = screen.getByRole("status");
  expect(status.querySelector("img")?.getAttribute("src")).toBe("/ada.png");
  expect(within(status).getByText("Ada")).toBeTruthy();
  expect(status.querySelector(".transfer-heading")?.textContent).toContain("handoff.status_failed");
  expect(status.querySelector("p")?.textContent).toBe("@Ben Verify expiry");
  expect(within(status).getByText("Runtime offline")).toBeTruthy();
});

it("formats composer delegation instructions as conversational @mentions", () => {
  expect(formatDelegationRequestDisplay(
    "Please use Direct Delegation to ask @Ada [agent-1] to do the following, then verify the result and reply. If delegation is unavailable, explain why.\nplease take this task",
  )).toBe("@Ada please take this task");
  expect(formatDelegationRequestDisplay(
    "请使用直接委派功能将以下工作交给 @Ada [agent-1]，收到结果后核验并回复。如无法委派，请说明原因。\nplease take this task",
  )).toBe("@Ada please take this task");
  expect(formatDelegationRequestDisplay("Regular message")).toBe("Regular message");
});

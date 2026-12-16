import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { ConnectionsSection } from "../src/components/connections/ConnectionsSection";
import { ConnectionGrantField } from "../src/components/connections/ConnectionGrantField";
import { Composer } from "../src/components/composer/Composer";
import { TaskDrawer } from "../src/components/task-board/TaskDrawer";
import { emptyBacklogForm, emptyRoutineForm, type TaskBoardFormState } from "../src/lib/taskBoardForm";
import type { CurrentUser, ProjectRecord } from "../src/types";
import * as connectionsApi from "../src/api-client/connections";

vi.mock("@/components/ui/Drawer", () => ({ Drawer: ({ children, footer }: any) => <>{children}{footer}</> }));
vi.mock("../src/components/assignment/AssignmentField", () => ({ AssignmentField: () => <div data-testid="assignment" /> }));

vi.mock("../src/api-client/connections", async importOriginal => ({
  ...await importOriginal<typeof import("../src/api-client/connections")>(),
  listConnections: vi.fn(async () => ({ connections: [{ id: "github-1", provider: "github", identity: "octocat", label: "Personal", status: "connected", actions: ["github.list_issues"] }] })),
  listConnectionProviders: vi.fn(async () => ({ providers: [{ id: "github", name: "GitHub", configured: true, actions: ["github.list_issues"] }] })),
  connectionResources: vi.fn(async () => ({ resources: [{ id: "octo/hello", name: "octo/hello" }], nextCursor: null })),
  connectionUsage: vi.fn(async () => ({ usage: [] })),
  getConnectionGrants: vi.fn(async () => ({ grants: [], readOnly: false })),
  disconnectConnection: vi.fn(async () => ({ disconnected: true })),
  startConnection: vi.fn(async () => ({ url: "https://github.com/authorize" })),
  revokeThreadGrant: vi.fn(async () => ({ revoked: true })),
  saveConnectionGrants: vi.fn(async () => ({})),
}));

function Wrapper({ children }: { children: React.ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

it("shows the real connected GitHub identity and no other providers", async () => {
  render(<ConnectionsSection />, { wrapper: Wrapper });
  expect(await screen.findByText("octocat")).toBeTruthy();
  expect(screen.queryByText("Slack")).toBeNull();
  expect(screen.queryByText("Gmail")).toBeNull();
  expect(screen.getByRole("button", { name: "connections.more_actions" })).toBeTruthy();
});

it("selects explicit resources and read actions for a work draft", async () => {
  const onChange = vi.fn();
  const view = render(<ConnectionGrantField value={[]} onChange={onChange} />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByText("connections.title"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /Personal/ }));
  expect(onChange).toHaveBeenCalledWith([{ connectionId: "github-1", resources: [], actions: ["github.list_issues"] }], []);
  view.rerender(<ConnectionGrantField value={[{ connectionId: "github-1", resources: [], actions: ["github.list_issues"] }]} onChange={onChange} />);
  fireEvent.click(await screen.findByRole("checkbox", { name: "octo/hello" }));
  await waitFor(() => expect(onChange).toHaveBeenLastCalledWith([{ connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] }], []));
});

it("explains mail consent before leaving Connections and shows the deployment availability", async () => {
  vi.mocked(connectionsApi.listConnectionProviders).mockResolvedValueOnce({ providers: [
    { id: "gmail", name: "Gmail", configured: true, actions: ["gmail.list_messages", "gmail.get_message"] },
    { id: "github", name: "GitHub", configured: false, actions: ["github.list_issues"] },
  ] });
  vi.mocked(connectionsApi.startConnection).mockClear();
  render(<ConnectionsSection />, { wrapper: Wrapper });
  expect(await within(await screen.findByRole("region", { name: "connections.available" })).findByText("GitHub")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "connections.connect GitHub" })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "connections.connect Gmail" }));
  expect(await screen.findByText("connections.mail_consent")).toBeTruthy();
  expect(connectionsApi.startConnection).not.toHaveBeenCalled();
  const body = screen.getByRole("checkbox", { name: "connections.action.gmail_get_message" });
  expect(body.getAttribute("aria-checked")).toBe("true");
  vi.mocked(connectionsApi.startConnection).mockRejectedValueOnce(new Error("cancelled"));
  fireEvent.click(screen.getByRole("button", { name: /connections.continue_to_provider/ }));
  await waitFor(() => expect(connectionsApi.startConnection).toHaveBeenCalledWith("gmail", undefined, true));
});

it("allows a new Gmail connection to opt out of reading bodies", async () => {
  vi.mocked(connectionsApi.listConnectionProviders).mockResolvedValueOnce({ providers: [
    { id: "gmail", name: "Gmail", configured: true, actions: ["gmail.list_messages", "gmail.get_message"] },
  ] });
  vi.mocked(connectionsApi.startConnection).mockClear();
  vi.mocked(connectionsApi.startConnection).mockRejectedValueOnce(new Error("cancelled"));
  render(<ConnectionsSection />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByRole("button", { name: "connections.connect Gmail" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "connections.action.gmail_get_message" }));
  fireEvent.click(screen.getByRole("button", { name: /connections.continue_to_provider/ }));
  await waitFor(() => expect(connectionsApi.startConnection).toHaveBeenCalledWith("gmail", undefined, false));
});

it.each([true, false, undefined])("preserves Gmail body permission %s when reconnecting", async readMessageBodies => {
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [
    { id: "gmail-1", provider: "gmail", identity: "mail@example.com", label: "Mailbox", status: "reconnect_required",
      readMessageBodies, actions: ["gmail.list_messages", "gmail.get_message"] },
  ] });
  vi.mocked(connectionsApi.startConnection).mockClear();
  vi.mocked(connectionsApi.startConnection).mockRejectedValueOnce(new Error("cancelled"));
  render(<ConnectionsSection />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByRole("button", { name: "connections.reconnect" }));
  expect(screen.getByRole("checkbox", { name: "connections.action.gmail_get_message" }).getAttribute("aria-checked"))
    .toBe(String(readMessageBodies ?? false));
  fireEvent.click(screen.getByRole("button", { name: /connections.continue_to_provider/ }));
  await waitFor(() => expect(connectionsApi.startConnection).toHaveBeenCalledWith("gmail", "gmail-1", readMessageBodies ?? false));
});

it("defaults Gmail to Inbox listing and requires listing for body access", async () => {
  const onChange = vi.fn();
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [
    { id: "gmail-1", provider: "gmail", identity: "mail@example.com", label: "Gmail mailbox", status: "connected",
      actions: ["gmail.list_messages", "gmail.get_message"] },
  ] });
  vi.mocked(connectionsApi.connectionResources).mockResolvedValueOnce({ resources: [{ id: "inbox", name: "Inbox" }], nextCursor: null });
  const view = render(<ConnectionGrantField value={[]} onChange={onChange} />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByText("connections.title"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /Gmail mailbox/ }));
  expect(onChange).toHaveBeenLastCalledWith([{ connectionId: "gmail-1", resources: ["inbox"], actions: ["gmail.list_messages"] }], []);
  const grant = { connectionId: "gmail-1", resources: ["inbox"], actions: [] };
  view.rerender(<ConnectionGrantField value={[grant]} onChange={onChange} />);
  const body = await screen.findByRole("checkbox", { name: "connections.action.gmail_get_message" });
  expect(body.getAttribute("aria-disabled")).toBe("true");
  expect(await screen.findByText("connections.mail_shared_with_agent")).toBeTruthy();
  view.rerender(<ConnectionGrantField value={[{ ...grant, actions: ["gmail.list_messages", "gmail.get_message"] }]} onChange={onChange} />);
  fireEvent.click(screen.getByRole("checkbox", { name: "connections.action.gmail_list_messages" }));
  expect(onChange).toHaveBeenLastCalledWith([grant], []);
});

function composer(
  onSend = vi.fn(async () => true),
  overrides: Partial<React.ComponentProps<typeof Composer>> = {},
) {
  return <Composer logicalAgents={[]} activeLogicalAgentId={null}
    onLogicalAgentPicked={vi.fn()} activeAgentDisplayName="Ada" selectedUser="u1" initializingThread={false}
    runtimeNodes={[]} runtimeNodeId="node" selectedRuntimeNode={null} activeRuntimeNode={null}
    onRuntimeNodeChange={vi.fn()} running={false} onSend={onSend} onCancelRun={vi.fn()}
    {...overrides} />;
}

const gmail = { id: "primary", provider: "gmail", label: "Primary", identity: "p@example.com",
  status: "connected" as const, readMessageBodies: true, actions: ["gmail.list_messages", "gmail.get_message"] };

it("adds a configured Gmail mailbox in one click to a new Thread", async () => {
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [gmail] });
  const send = vi.fn(async () => true);
  const readyNode = { id: "node", agents: { codex: "ready" }, capabilities: ["service-connections"] } as never;
  render(composer(send, { initializingThread: true, selectedRuntimeNode: readyNode }), { wrapper: Wrapper });
  fireEvent.click(screen.getByRole("button", { name: "composer.add_menu.trigger" }));
  fireEvent.click(await screen.findByRole("button", { name: /p@example.com/ }));
  await screen.findByRole("button", { name: "composer.remove_connection" });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Summarize mail" } });
  fireEvent.submit(document.querySelector("form.composer")!);
  await waitFor(() => expect(send).toHaveBeenCalledWith(undefined, undefined, {
    connectionGrants: [{ connectionId: gmail.id, resources: ["inbox"], actions: gmail.actions }],
  }));
});

it.each(["task", "automation"] as const)("uses the selected mailbox permissions in a %s", async targetType => {
  const other = { ...gmail, id: "other", label: "Other", identity: "o@example.com", readMessageBodies: false };
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [gmail, other] });
  const onChange = vi.fn();
  render(<ConnectionGrantField targetType={targetType} value={[]} onChange={onChange} />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByText("connections.title"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /Primary/ }));
  expect(onChange).toHaveBeenLastCalledWith([{ connectionId: gmail.id, resources: ["inbox"], actions: gmail.actions }], []);
  fireEvent.click(screen.getByRole("checkbox", { name: /Other/ }));
  expect(onChange).toHaveBeenLastCalledWith([{ connectionId: other.id, resources: ["inbox"], actions: ["gmail.list_messages"] }], []);
});

it.each(["task", "automation"] as const)("lets the owner add newly allowed Gmail body access to an existing %s", async targetType => {
  const grant = { id: "saved-grant", revision: 2, connectionId: gmail.id, resources: ["inbox"], actions: ["gmail.list_messages"] };
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [gmail] });
  vi.mocked(connectionsApi.getConnectionGrants).mockResolvedValueOnce({ targetType, targetId: "work", readOnly: false, grants: [grant] });
  vi.mocked(connectionsApi.connectionResources).mockResolvedValueOnce({ resources: [{ id: "inbox", name: "Inbox" }], nextCursor: null });
  const onChange = vi.fn();
  render(<ConnectionGrantField targetType={targetType} targetId="work" onChange={onChange} />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByText("connections.title"));
  const body = await screen.findByRole("checkbox", { name: "connections.action.gmail_get_message" });
  expect(body.getAttribute("aria-checked")).toBe("false");
  expect(body.getAttribute("aria-disabled")).not.toBe("true");
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(body);
  expect(onChange).toHaveBeenLastCalledWith([{ ...grant, actions: gmail.actions }], [grant.id]);
});

it("keeps Gmail body access unavailable when the mailbox allows listing only", async () => {
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [
    { ...gmail, readMessageBodies: false, actions: ["gmail.list_messages"] },
  ] });
  vi.mocked(connectionsApi.connectionResources).mockResolvedValueOnce({ resources: [{ id: "inbox", name: "Inbox" }], nextCursor: null });
  const onChange = vi.fn();
  render(<ConnectionGrantField value={[{ connectionId: gmail.id, resources: ["inbox"], actions: ["gmail.list_messages"] }]}
    onChange={onChange} />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByText("connections.title"));
  expect(screen.queryByRole("checkbox", { name: "connections.action.gmail_get_message" })).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("shows the inherited Gmail scope without letting an Automation-generated Task expand it", async () => {
  const grant = { id: "occurrence-grant", revision: 1, connectionId: gmail.id, resources: ["inbox"], actions: ["gmail.list_messages"] };
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [gmail] });
  vi.mocked(connectionsApi.getConnectionGrants).mockResolvedValueOnce({ targetType: "task", targetId: "occurrence", readOnly: true, grants: [grant] });
  vi.mocked(connectionsApi.connectionResources).mockResolvedValueOnce({ resources: [{ id: "inbox", name: "Inbox" }], nextCursor: null });
  const onChange = vi.fn();
  render(<ConnectionGrantField targetType="task" targetId="occurrence" onChange={onChange} />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByText("connections.title"));
  expect(await screen.findByText("connections.inherited")).toBeTruthy();
  const body = await screen.findByRole("checkbox", { name: "connections.action.gmail_get_message" });
  expect(body.getAttribute("aria-checked")).toBe("false");
  expect(body.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(body);
  expect(onChange).not.toHaveBeenCalled();
});

it("keeps Connections out of the composer even when GitHub is connected", async () => {
  vi.mocked(connectionsApi.listConnections).mockClear();
  vi.mocked(connectionsApi.getConnectionGrants).mockClear();
  render(composer(), { wrapper: Wrapper });
  await screen.findByRole("textbox");
  expect(screen.queryByText("connections.title")).toBeNull();
  expect(connectionsApi.listConnections).not.toHaveBeenCalled();
  expect(connectionsApi.getConnectionGrants).not.toHaveBeenCalled();
});

it("keeps a draft's grants visible after their connection is gone so they can be removed", async () => {
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [] });
  render(<ConnectionGrantField value={[{ connectionId: "gone", resources: ["octo/hello"], actions: ["github.list_issues"] }]} onChange={vi.fn()} />, { wrapper: Wrapper });
  expect(await screen.findByText("connections.title")).toBeTruthy();
});

it("sends ordinary messages without reading or changing Connection Grants", async () => {
  vi.mocked(connectionsApi.saveConnectionGrants).mockClear();
  const send = vi.fn(async () => true);
  render(composer(send), { wrapper: Wrapper });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "First message" } });
  fireEvent.submit(document.querySelector("form.composer")!);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenLastCalledWith(undefined, undefined, {});
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Second message" } });
  fireEvent.submit(document.querySelector("form.composer")!);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(connectionsApi.saveConnectionGrants).not.toHaveBeenCalled();
});

it("keeps inherited Automation access read-only in the picker", async () => {
  vi.mocked(connectionsApi.getConnectionGrants).mockResolvedValueOnce({ targetType: "task", targetId: "occurrence", readOnly: true,
    grants: [{ id: "grant", revision: 1, connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] }] });
  const onChange = vi.fn();
  render(<ConnectionGrantField targetType="task" targetId="occurrence" onChange={onChange} />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByText("connections.title"));
  const resource = await screen.findByRole("checkbox", { name: "octo/hello" });
  fireEvent.click(resource);
  expect(onChange).not.toHaveBeenCalled();
});


it("disconnecting invalidates the actual task list and record caches", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["relay", "tasks"], []);
  client.setQueryData(["task-record", "task"], { id: "task" });
  const view = render(<QueryClientProvider client={client}><ConnectionsSection /></QueryClientProvider>);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "connections.more_actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "connections.disconnect" }));
  fireEvent.click(await screen.findByRole("button", { name: "connections.confirm_disconnect" }));
  await waitFor(() => expect(client.getQueryState(["relay", "tasks"])?.isInvalidated).toBe(true));
  expect(client.getQueryState(["task-record", "task"])?.isInvalidated).toBe(true);
  view.unmount(); client.clear();
});

it("selects a connection in a new Thread composer and sends connectionGrants", async () => {
  const send = vi.fn(async () => true);
  const readyNode = { id: "node", name: "Work computer", agents: { codex: "ready" }, capabilities: ["service-connections"] } as never;
  const view = render(composer(send, { initializingThread: true, selectedRuntimeNode: readyNode }), { wrapper: Wrapper });

  fireEvent.click(screen.getByRole("button", { name: "composer.add_menu.trigger" }));
  fireEvent.click(await screen.findByRole("button", { name: /Personal/ }));
  fireEvent.click(await screen.findByRole("checkbox", { name: "octo/hello" }));
  fireEvent.click(screen.getByRole("button", { name: "composer.add_menu.apply" }));

  expect(await screen.findByRole("button", { name: "composer.remove_connection" })).toBeTruthy();

  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Summarize open issues" } });
  fireEvent.submit(document.querySelector("form.composer")!);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenLastCalledWith(undefined, undefined, {
    connectionGrants: [{ connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] }],
  });
  view.unmount();
});

it("loads and updates connections in an existing Task Thread composer", async () => {
  vi.mocked(connectionsApi.getConnectionGrants).mockResolvedValueOnce({
    targetType: "task",
    targetId: "task-1",
    readOnly: false,
    grants: [{ id: "g1", revision: 1, connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] }],
  });
  vi.mocked(connectionsApi.saveConnectionGrants).mockResolvedValueOnce({
    targetType: "task",
    targetId: "task-1",
    grants: [],
  });
  const view = render(composer(vi.fn(async () => true), { sessionId: "session-task-1", taskId: "task-1" }), { wrapper: Wrapper });

  const remove = await screen.findByRole("button", { name: "composer.remove_connection" });
  fireEvent.click(remove);
  await waitFor(() => expect(connectionsApi.saveConnectionGrants).toHaveBeenCalledWith("thread", "session-task-1", [], [
    { id: "g1", revision: 1, connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] },
  ], "task-1"));
  view.unmount();
});

it("keeps inherited Automation connections read-only in a Task Thread composer", async () => {
  vi.mocked(connectionsApi.getConnectionGrants).mockResolvedValueOnce({
    targetType: "task",
    targetId: "occurrence-1",
    readOnly: true,
    grants: [{ id: "g1", revision: 1, connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] }],
  });
  const view = render(composer(vi.fn(async () => true), { sessionId: "session-occ-1", taskId: "occurrence-1" }), { wrapper: Wrapper });

  expect(await screen.findByText("octo/hello")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "composer.remove_connection" })).toBeNull();
  view.unmount();
});

it("shows quick search in the composer Connections list when many connections exist", async () => {
  const manyConnections = [
    { id: "gh-1", provider: "github", identity: "octocat", label: "Personal GitHub", status: "connected" as const, actions: ["github.list_issues"] },
    { id: "gh-2", provider: "github", identity: "acme-bot", label: "Acme GitHub", status: "connected" as const, actions: ["github.list_issues"] },
    { id: "gm-1", provider: "gmail", identity: "alice@example.com", label: "alice@example.com", status: "connected" as const, actions: ["gmail.list_messages", "gmail.get_message"] },
    { id: "gm-2", provider: "gmail", identity: "ops@example.com", label: "ops@example.com", status: "connected" as const, actions: ["gmail.list_messages", "gmail.get_message"] },
    { id: "gm-3", provider: "gmail", identity: "work@contoso.com", label: "work@contoso.com", status: "connected" as const, actions: ["gmail.list_messages", "gmail.get_message"] },
    { id: "gm-4", provider: "gmail", identity: "finance@contoso.com", label: "finance@contoso.com", status: "connected" as const, actions: ["gmail.list_messages", "gmail.get_message"] },
  ];
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: manyConnections });
  const view = render(composer(vi.fn(async () => true), { initializingThread: true }), { wrapper: Wrapper });

  fireEvent.click(screen.getByRole("button", { name: "composer.add_menu.trigger" }));
  const search = await screen.findByRole("searchbox", { name: "composer.add_menu.search_connections" });
  expect(screen.getAllByRole("listitem")).toHaveLength(6);

  fireEvent.change(search, { target: { value: "ops@example" } });
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("button", { name: /ops@example\.com/ })).toBeTruthy();

  fireEvent.change(search, { target: { value: "nonexistent" } });
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  expect(screen.getByText("composer.add_menu.no_matching_connections")).toBeTruthy();

  // Closing and reopening clears the filter.
  fireEvent.click(screen.getByRole("button", { name: "composer.add_menu.trigger" }));
  fireEvent.click(screen.getByRole("button", { name: "composer.add_menu.trigger" }));
  expect((await screen.findByRole("searchbox", { name: "composer.add_menu.search_connections" }) as HTMLInputElement).value).toBe("");
  expect(screen.getAllByRole("listitem")).toHaveLength(6);
  view.unmount();
});

it("hides quick search in the composer Connections list when few connections exist", async () => {
  const view = render(composer(vi.fn(async () => true), { initializingThread: true }), { wrapper: Wrapper });

  fireEvent.click(screen.getByRole("button", { name: "composer.add_menu.trigger" }));
  await screen.findByRole("button", { name: /Personal/ });
  expect(screen.queryByRole("searchbox", { name: "composer.add_menu.search_connections" })).toBeNull();
  view.unmount();
});

it("shows a connect prompt when no services are connected yet", async () => {
  vi.mocked(connectionsApi.listConnections).mockResolvedValueOnce({ connections: [] });
  render(<ConnectionGrantField value={[]} onChange={vi.fn()} />, { wrapper: Wrapper });
  expect(await screen.findByText("connections.none_connected")).toBeTruthy();
  const link = screen.getByRole("link", { name: "connections.connect" }) as HTMLAnchorElement;
  expect(link.getAttribute("href")).toBe("/connections");
});

it("summarizes selected connections on the collapsed card", async () => {
  render(
    <ConnectionGrantField
      value={[{ connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] }]}
      onChange={vi.fn()}
    />,
    { wrapper: Wrapper },
  );
  expect(await screen.findByText("Personal")).toBeTruthy();
  expect(screen.getByText("octo/hello")).toBeTruthy();
});

it.each(["backlog", "routine"] as const)("shows Connections outside More options when creating a new %s", async (variant) => {
  const user = { userId: "u1", username: "ada" } as CurrentUser;
  const projects = [{ id: "p1", name: "Launch", enabled: true, members: [] }] as unknown as ProjectRecord[];
  function DrawerHarness() {
    const [form, setForm] = useState<TaskBoardFormState>(() =>
      variant === "routine" ? emptyRoutineForm(user) : { ...emptyBacklogForm(user), projectId: "p1" },
    );
    return (
      <TaskDrawer
        open
        form={form}
        onChange={setForm}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
        saving={false}
        title="New"
        subtitle="Draft"
        projects={projects}
        logicalAgents={[]}
      />
    );
  }
  render(<DrawerHarness />, { wrapper: Wrapper });
  const connectionsTitle = await screen.findByText("connections.title");
  const moreOptions = screen.getByText("backlog.more_options").closest("details")!;
  expect(moreOptions.open).toBe(false);
  expect(moreOptions.contains(connectionsTitle)).toBe(false);
  // Clicking Connections on a new task or automation reveals GitHub (not mail-only).
  fireEvent.click(connectionsTitle);
  expect(await screen.findByRole("checkbox", { name: /Personal/ })).toBeTruthy();
});

it("revokes the direct Thread grant listed in Settings even when the Thread now uses Task access", async () => {
  vi.mocked(connectionsApi.connectionUsage).mockResolvedValueOnce({ usage: [{
    targetType: "thread", targetId: "thread", title: "Old run", readOnly: false,
    grant: { id: "direct", connectionId: "github-1", resources: ["octo/hello"], actions: ["github.list_issues"] },
  }] });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    render(<ConnectionsSection />, { wrapper: Wrapper });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "connections.more_actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "connections.manage_usage" }));
    await user.click(await screen.findByRole("button", { name: "connections.revoke" }));
    await waitFor(() => expect(connectionsApi.revokeThreadGrant).toHaveBeenCalledWith("thread", "direct"));
  } finally {
    confirm.mockRestore();
  }
});

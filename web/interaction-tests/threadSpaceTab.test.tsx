import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ThreadSpacePanel } from "../src/components/space/ThreadSpacePanel";
import { APP_NAVIGATION_EVENT } from "../src/lib/appRoute";

vi.mock("../src/components/space/ThreadSpaceFiles", () => ({
  ThreadSpaceFiles: () => <div data-testid="project-files" />,
  RefreshFilesButton: () => null,
  useRefreshProjectFiles: () => () => undefined,
}));

function panel(sessionId: string, projectId: string | null) {
  return (
    <ThreadSpacePanel
      sessionId={sessionId}
      projectId={projectId}
      items={[]}
      showProducer={false}
      selectedArtifactId={null}
      onSelectArtifact={() => {}}
      onClose={() => {}}
      width={480}
      onResize={() => {}}
      onResizeActive={() => {}}
    />
  );
}

function navigate(url: string) {
  window.history.pushState({}, "", url);
  window.dispatchEvent(new Event(APP_NAVIGATION_EVENT));
}

describe("thread space tab", () => {
  it("keeps project files opt-in across thread changes", () => {
    window.history.replaceState({}, "", "/threads/one?space=1");
    const { rerender } = render(panel("one", "p1"));
    expect(screen.queryByTestId("project-files")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "space.tab_project" }));
    expect(screen.getByTestId("project-files")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "space.tab_thread" }));
    expect(screen.queryByTestId("project-files")).toBeNull();
    expect(new URL(window.location.href).searchParams.get("spaceTab")).toBeNull();
    rerender(panel("one", "p1"));
    expect(screen.queryByTestId("project-files")).toBeNull();

    act(() => navigate("/threads/two?space=1"));
    rerender(panel("two", "p1"));
    expect(screen.queryByTestId("project-files")).toBeNull();
  });

  it("honours a linked project tab on arrival without rewriting the URL", () => {
    window.history.replaceState({}, "", "/threads/one?space=1&spaceTab=project");
    render(panel("one", "p1"));
    expect(screen.getByTestId("project-files")).toBeTruthy();
    expect(window.location.search).toBe("?space=1&spaceTab=project");

    fireEvent.click(screen.getByRole("tab", { name: "space.tab_thread" }));
    expect(screen.queryByTestId("project-files")).toBeNull();
    expect(window.location.search).toBe("?space=1");

    fireEvent.click(screen.getByRole("tab", { name: "space.tab_project" }));
    expect(screen.getByTestId("project-files")).toBeTruthy();
    expect(window.location.search).toBe("?space=1&spaceTab=project");
  });

  it("follows the default when a solo thread joins a project", () => {
    window.history.replaceState({}, "", "/threads/one?space=1");
    const { rerender } = render(panel("one", null));
    expect(screen.queryByTestId("project-files")).toBeNull();
    rerender(panel("one", "p1"));
    expect(screen.queryByTestId("project-files")).toBeNull();
  });
});

it("shows preparation in place of an empty file list", () => {
  window.history.replaceState({}, "", "/threads/one?space=1");
  render(<ThreadSpacePanel {...panel("one", null).props}
    artifactIndexStatus={{ pending: 2, indexed: 3, failed: 1, overflow: 50 }} />);
  const status = screen.getByRole("status");
  expect(status.textContent).toContain("space.index_pending");
  expect(status.textContent).toContain("space.index_failed");
  expect(status.textContent).toContain("space.index_overflow");
  expect(screen.queryByText("space.empty_title")).toBeNull();
});

it("shows live subagents without files, preserves collapse and isolates project files and threads", () => {
  window.history.replaceState({}, "", "/threads/one?space=1");
  const view = (sessionId: string, streaming = true) => (
    <ThreadSpacePanel {...panel(sessionId, "project").props} subagentRuns={[{
      runId: "run", streaming, label: "Reviewer", events: [{
        id: "child", senderThreadId: "root", receiverThreadIds: ["child"], tool: "spawnAgent",
        prompt: "Check login", model: "sonnet", reasoningEffort: null, status: "completed",
        agentsStates: { child: { status: "running", message: "Checking" } },
      }],
    }]} />
  );
  const { rerender } = render(view("one"));
  expect(screen.getByText("Check login")).toBeTruthy();
  expect(screen.queryByText("space.empty_title")).toBeNull();
  fireEvent.click(screen.getByText("Check login"));
  expect(screen.getByText("Checking")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /subagents_title/ }));
  rerender(view("one"));
  expect(screen.queryByText("Check login")).toBeNull();
  rerender(view("two"));
  expect(screen.getByText("Check login")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "space.tab_project" }));
  expect(screen.queryByText("Check login")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "space.tab_thread" }));
  rerender(view("two", false));
  expect(screen.getByRole("button", { name: /subagents_title/ }).getAttribute("aria-expanded")).toBe("false");
});

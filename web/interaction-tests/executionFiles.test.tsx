import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { listTaskArtifacts } from "../src/api";
import { useExecutionFiles } from "../src/hooks/useExecutionFiles";
import type { ArtifactIndexItem } from "../src/types";

vi.mock("../src/api", () => ({ listTaskArtifacts: vi.fn() }));

const file = (id: string, sessionId: string): ArtifactIndexItem => ({
  id, sessionId, kind: "workspace_file", path: "design.html", title: "design.html",
  workspaceRelativePath: "design.html", createdAt: "2026-12-31T00:00:00Z",
});

it("scopes task files to the route, refreshes on arrival, and keeps thread history selectable", async () => {
  const client = new QueryClient();
  const current = file("current", "s1");
  const previous = file("previous", "s2");
  const added = file("new", "s1");
  const list = vi.mocked(listTaskArtifacts);
  list.mockImplementation(async taskId => ({ taskId, artifacts: taskId === "a" ? [previous] : [] }));
  const { result, rerender } = renderHook(
    ({ id, files }: { id?: string; files: ArtifactIndexItem[] }) => useExecutionFiles(id, files),
    { initialProps: { id: "a", files: [current] },
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
  );
  await waitFor(() => expect(result.current.listed).toEqual([previous]));
  expect(result.current.selectable).toEqual([current, previous]);
  list.mockImplementation(async taskId => ({ taskId, artifacts: taskId === "a" ? [added] : [] }));
  rerender({ id: "a", files: [added, current] });
  await waitFor(() => expect(result.current.listed).toEqual([added]));
  rerender({ id: "b", files: [current] });
  expect(result.current.listed).toEqual([]);
  expect(result.current.selectable).toEqual([current]);
  rerender({ files: [current] });
  expect(result.current.listed).toEqual([current]);
});

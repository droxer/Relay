import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { RelayArtifact } from "relay-core";
import { WorkspaceFilePreview } from "../src/components/workspace/WorkspaceFilePreview";
import { WorkspaceFileList } from "../src/components/workspace/WorkspaceFileList";
import { WorkspaceFileIcon } from "../src/components/artifact/ArtifactKindIcon";
import { ArtifactBody } from "../src/components/artifact/ArtifactBody";

vi.mock("../src/api", () => ({
  readArtifactText: vi.fn(async () => "def greet(name: str) -> str:\n    return f'hi {name}'\n"),
  readArtifactBlob: vi.fn(),
}));

const baseFile = {
  scope: "shared" as const,
  nodeId: "computer-1",
  source: "live" as const,
  exists: true,
  isBinary: false,
  bytes: 120,
  contentBase64: null,
  truncated: false,
  limitBytes: 262144,
  generatedAt: "2026-12-04T00:00:00Z",
};

it("renders CSV files as a structured table in preview mode and code in source mode", () => {
  const csv = "Name,Score\nAlice,98\nBob,87\n";
  const { rerender } = render(
    <WorkspaceFilePreview
      name="scores.csv"
      data={{ ...baseFile, path: "scores.csv", content: csv }}
      isLoading={false}
      error={null}
      view="preview"
    />,
  );
  expect(screen.getByRole("table")).toBeTruthy();
  expect(screen.getByText("Alice")).toBeTruthy();
  expect(screen.getByText("98")).toBeTruthy();

  rerender(
    <WorkspaceFilePreview
      name="scores.csv"
      data={{ ...baseFile, path: "scores.csv", content: csv }}
      isLoading={false}
      error={null}
      view="source"
    />,
  );
  expect(screen.queryByRole("table")).toBeNull();
  expect(document.querySelector("code")?.textContent).toContain("Alice,98");
});

it("renders JSON files as an interactive tree in preview mode", () => {
  const json = '{"project":"Relay","stars":128}';
  render(
    <WorkspaceFilePreview
      name="config.json"
      data={{ ...baseFile, path: "config.json", content: json }}
      isLoading={false}
      error={null}
      view="preview"
    />,
  );
  expect(screen.getByText(/"Relay"/)).toBeTruthy();
  expect(screen.getByText("128")).toBeTruthy();
});

it("renders audio and video files with native media players", () => {
  const { container, rerender } = render(
    <WorkspaceFilePreview
      name="voice.mp3"
      data={{ ...baseFile, path: "voice.mp3", isBinary: true, content: null, contentBase64: "SUQz" }}
      isLoading={false}
      error={null}
      view="preview"
    />,
  );
  expect(container.querySelector("audio")?.getAttribute("src")).toBe("data:audio/mpeg;base64,SUQz");

  rerender(
    <WorkspaceFilePreview
      name="demo.mp4"
      data={{ ...baseFile, path: "demo.mp4", isBinary: true, content: null, contentBase64: "AAAA" }}
      isLoading={false}
      error={null}
      view="preview"
    />,
  );
  expect(container.querySelector("video")?.getAttribute("src")).toBe("data:video/mp4;base64,AAAA");
});

it("renders unknown binary files with a rich card and toggleable hex inspector", () => {
  render(
    <WorkspaceFilePreview
      name="firmware.bin"
      data={{ ...baseFile, path: "firmware.bin", isBinary: true, content: null, contentBase64: "SGVsbG8h" }}
      isLoading={false}
      error={null}
      view="preview"
    />,
  );
  expect(screen.getByText("firmware.bin")).toBeTruthy();
  const inspectBtn = screen.getByRole("button", { name: "preview.inspect_hex" });
  fireEvent.click(inspectBtn);
  expect(screen.getByText(/48 65 6c 6c 6f 21/)).toBeTruthy();
});

it("renders official format icons in WorkspaceFileList and WorkspaceFileIcon", () => {
  const { container } = render(
    <WorkspaceFileList
      path=""
      selectedPath=""
      isLoading={false}
      error={null}
      data={{
        scope: "shared",
        source: "live",
        nodeId: "node-1",
        path: "",
        exists: true,
        generatedAt: "2026-12-04T00:00:00Z",
        entries: [
          { name: "report.pdf", path: "report.pdf", kind: "file", bytes: 100, updatedAt: "2026-12-04T00:00:00Z" },
          { name: "app.ts", path: "app.ts", kind: "file", bytes: 50, updatedAt: "2026-12-04T00:00:00Z" },
        ],
      }}
      onOpenDirectory={() => undefined}
      onSelectFile={() => undefined}
      onRetry={() => undefined}
    />,
  );
  expect(container.querySelectorAll("svg.file-format-icon").length).toBe(2);

  const { container: iconContainer } = render(<WorkspaceFileIcon name="deck.pptx" size={16} />);
  expect(iconContainer.querySelector("svg.file-format-icon")).toBeTruthy();
});

it("syntax-highlights code files in WorkspaceFilePreview and ArtifactBody, including shebang scripts", async () => {
  const { container } = render(
    <WorkspaceFilePreview
      name="deploy"
      data={{ ...baseFile, path: "deploy", content: "#!/usr/bin/env python3\ndef main():\n    return 1\n" }}
      isLoading={false}
      error={null}
      view="source"
    />,
  );
  await waitFor(() => {
    expect(container.querySelector("code.hljs .hljs-keyword")?.textContent).toBe("def");
  });
  expect(container.querySelector(".code-view-lang")?.textContent).toBe("python");

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pyArtifact = {
    id: "py-1",
    kind: "workspace_file",
    title: "greet.py",
    workspaceRelativePath: "src/greet.py",
    contentType: "text/plain",
    createdAt: "2026-12-04T00:00:00Z",
  } as RelayArtifact;
  const { container: artifactContainer } = render(
    <QueryClientProvider client={client}>
      <ArtifactBody artifact={pyArtifact} sessionId="ses-1" view="preview" />
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect(artifactContainer.querySelector("code.hljs .hljs-keyword")?.textContent).toBe("def");
  });
  client.clear();
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { RelayArtifact } from "relay-core";

import {
  artifactDownloadName,
  artifactFileName,
  artifactPreviewMode,
  artifactRawHref,
  artifactRenderMode,
  artifactRowFolder,
  artifactShowsKind,
  formatArtifactDate,
  workspaceFilePreviewMode,
} from "../src/lib/artifactPreview.js";

function artifact(overrides: Partial<RelayArtifact> = {}): RelayArtifact {
  return {
    id: "art_1",
    kind: "workspace_file",
    title: "report",
    path: "/workspace/report.md",
    createdAt: "2026-08-09T10:00:00.000Z",
    contentType: "text/markdown",
    ...overrides,
  };
}

describe("workspaceFilePreviewMode", () => {
  it("maps image content types to an inline image preview", () => {
    assert.equal(workspaceFilePreviewMode("image/png"), "image");
    assert.equal(workspaceFilePreviewMode("image/svg+xml"), "image");
    assert.equal(workspaceFilePreviewMode("IMAGE/JPEG"), "image");
  });

  it("maps pdf and html to frame previews", () => {
    assert.equal(workspaceFilePreviewMode("application/pdf"), "pdf");
    assert.equal(workspaceFilePreviewMode("text/html"), "html");
    assert.equal(workspaceFilePreviewMode("text/html; charset=utf-8"), "html");
  });

  it("maps text-like content to a plain text preview", () => {
    assert.equal(workspaceFilePreviewMode("text/csv"), "text");
    assert.equal(workspaceFilePreviewMode("text/tab-separated-values"), "text");
    assert.equal(workspaceFilePreviewMode("application/json"), "text");
  });

  it("maps office documents, archives, audio, video, and fonts to their preview modes", () => {
    assert.equal(workspaceFilePreviewMode("application/vnd.openxmlformats-officedocument.presentationml.presentation"), "office");
    assert.equal(workspaceFilePreviewMode("application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "office");
    assert.equal(workspaceFilePreviewMode("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"), "office");
    assert.equal(workspaceFilePreviewMode("application/zip"), "archive");
    assert.equal(workspaceFilePreviewMode("audio/mpeg"), "audio");
    assert.equal(workspaceFilePreviewMode("video/mp4"), "video");
    assert.equal(workspaceFilePreviewMode("font/woff2"), "font");
  });

  it("falls back to none for opaque binaries and missing types", () => {
    assert.equal(workspaceFilePreviewMode("application/octet-stream"), "none");
    assert.equal(workspaceFilePreviewMode(undefined), "none");
    assert.equal(workspaceFilePreviewMode(""), "none");
  });
});

describe("artifactPreviewMode", () => {
  it("reads source files the daemon reports as octet-stream as text", () => {
    const script = artifact({
      title: "fetch-ai-news.mjs",
      path: "/workspace/tools/fetch-ai-news.mjs",
      workspaceRelativePath: "tools/fetch-ai-news.mjs",
      contentType: "application/octet-stream",
    });
    assert.equal(artifactPreviewMode(script), "text");
  });

  it("keeps the content type's answer when it has one", () => {
    assert.equal(artifactPreviewMode(artifact({ contentType: "image/png", title: "chart.png" })), "image");
    assert.equal(artifactPreviewMode(artifact({ contentType: "text/markdown" })), "text");
  });

  it("recognizes archives, office files, and media even when reported as octet-stream", () => {
    const archive = artifact({
      title: "bundle.zip",
      path: "/workspace/bundle.zip",
      workspaceRelativePath: "bundle.zip",
      contentType: "application/octet-stream",
    });
    assert.equal(artifactPreviewMode(archive), "archive");
    assert.equal(artifactPreviewMode(artifact({ title: "deck.pptx", path: "deck.pptx", contentType: "application/octet-stream" })), "office");
    assert.equal(artifactPreviewMode(artifact({ title: "clip.mp4", path: "clip.mp4", contentType: "application/octet-stream" })), "video");
    assert.equal(artifactPreviewMode(artifact({ title: "voice.mp3", path: "voice.mp3", contentType: "application/octet-stream" })), "audio");
  });

  it("leaves unknown opaque binaries without a direct preview mode", () => {
    const bin = artifact({
      title: "firmware.bin",
      path: "/workspace/firmware.bin",
      workspaceRelativePath: "firmware.bin",
      contentType: "application/octet-stream",
    });
    assert.equal(artifactPreviewMode(bin), "none");
  });
});

describe("artifactRenderMode", () => {
  it("gives agent-authored prose kinds a Markdown reading", () => {
    for (const kind of ["plan", "review", "summary"] as const) {
      assert.equal(artifactRenderMode(artifact({ kind, contentType: undefined })), "markdown");
    }
  });

  it("leaves raw stream kinds with only their source reading", () => {
    for (const kind of ["diff", "command_log", "test_output", "agent_output"] as const) {
      assert.equal(artifactRenderMode(artifact({ kind, contentType: undefined })), "none");
    }
  });

  it("reads Markdown workspace files off the filename, not the text content type", () => {
    assert.equal(
      artifactRenderMode(artifact({ contentType: "text/markdown", workspaceRelativePath: "docs/plan.md" })),
      "markdown",
    );
    assert.equal(
      artifactRenderMode(artifact({ contentType: "text/plain", workspaceRelativePath: "notes.MARKDOWN" })),
      "markdown",
    );
    assert.equal(
      artifactRenderMode(artifact({ contentType: "text/plain", workspaceRelativePath: "run.log" })),
      "none",
    );
  });

  it("gives HTML workspace files a document reading from the content type alone", () => {
    assert.equal(
      artifactRenderMode(artifact({ contentType: "text/html; charset=utf-8", workspaceRelativePath: "out" })),
      "html",
    );
  });

  it("offers no switch for files that have no source reading or no preview", () => {
    assert.equal(artifactRenderMode(artifact({ contentType: "image/png", path: "chart.png" })), "none");
    assert.equal(artifactRenderMode(artifact({ contentType: "application/pdf", path: "report.pdf" })), "none");
    assert.equal(artifactRenderMode(artifact({ contentType: "application/zip", path: "bundle.zip" })), "none");
    assert.equal(artifactRenderMode(artifact({ contentType: undefined, path: "mystery" })), "none");
  });

  it("does not mistake a dotted title for an extension when a path exists", () => {
    assert.equal(
      artifactRenderMode(artifact({ contentType: "text/plain", title: "summary.md", path: "/w/out.txt" })),
      "none",
    );
  });
});

describe("artifactFileName", () => {
  it("prefers the workspace-relative path over the absolute path and title", () => {
    assert.equal(
      artifactFileName(artifact({ workspaceRelativePath: "docs/plan.md", path: "/workspace/docs/plan.md" })),
      "docs/plan.md",
    );
    assert.equal(artifactFileName(artifact({ path: "/workspace/report.md" })), "/workspace/report.md");
  });
});

describe("artifactRawHref", () => {
  function setApiOrigin(t: import("node:test").TestContext, origin?: string) {
    const key = "NEXT_PUBLIC_RELAY_API_ORIGIN";
    const previous = process.env[key];
    if (origin === undefined) delete process.env[key];
    else process.env[key] = origin;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  it("URL-encodes both identifiers in a same-origin deployment", (t) => {
    setApiOrigin(t);
    assert.equal(artifactRawHref("ses 1", "art/2"), "/api/v1/threads/ses%201/artifacts/art%2F2");
  });

  it("sends previews and downloads to the configured API origin", (t) => {
    setApiOrigin(t, "https://api.example.com/");
    assert.equal(
      artifactRawHref("ses 1", "art/2"),
      "https://api.example.com/api/v1/threads/ses%201/artifacts/art%2F2",
    );
  });
});

describe("artifactDownloadName", () => {
  it("replaces filesystem-reserved characters and collapses whitespace", () => {
    assert.equal(artifactDownloadName('notes/2026: "draft"?.md'), "notes 2026 draft .md");
  });

  it("falls back to a stable name when nothing usable is left", () => {
    assert.equal(artifactDownloadName(" /\\ "), "artifact");
  });
});

describe("artifactShowsKind", () => {
  it("hides the kind tag for workspace files, whose name already says what they are", () => {
    assert.equal(artifactShowsKind("workspace_file"), false);
  });

  it("keeps it for kinds a title does not name", () => {
    for (const kind of ["plan", "diff", "review", "summary", "command_log", "test_output", "agent_output"] as const) {
      assert.equal(artifactShowsKind(kind), true, kind);
    }
  });
});

describe("formatArtifactDate", () => {
  it("formats a timestamp with month, day, and time so versions differ", () => {
    const earlier = formatArtifactDate("2026-08-09T10:00:00.000Z", "en");
    const later = formatArtifactDate("2026-08-09T10:30:00.000Z", "en");
    assert.match(earlier, /Aug/);
    assert.notEqual(earlier, later);
  });

  it("returns empty for a missing value and the raw input when unparseable", () => {
    assert.equal(formatArtifactDate(undefined, "en"), "");
    assert.equal(formatArtifactDate("not a date", "en"), "not a date");
  });
});

describe("artifactRowFolder", () => {
  const run = "a6d390f3-f523-4fbc-a5dc-afe0e1a2b3c4";

  it("names nothing for a file directly in the deliverables folder", () => {
    assert.equal(artifactRowFolder("artifacts/report.md", "artifacts"), "");
  });

  it("names the folder beyond the deliverables folder", () => {
    assert.equal(artifactRowFolder("artifacts/charts/q3.png", "artifacts/"), "charts");
  });

  it("drops an automation run's id folder, which tells a reader nothing", () => {
    assert.equal(artifactRowFolder(`artifacts/${run}/ai-daily.md`, "artifacts"), "");
    assert.equal(artifactRowFolder(`artifacts/${run}/data/raw.csv`, "artifacts"), "data");
  });

  it("keeps the whole folder when there is no deliverables folder", () => {
    assert.equal(artifactRowFolder("notes/today.md", null), "notes");
  });
});

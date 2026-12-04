import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveFileFormatIcon } from "../src/lib/fileFormatIcon.js";

describe("resolveFileFormatIcon", () => {
  it("maps office and document formats to their official icon ids", () => {
    assert.equal(resolveFileFormatIcon("report.pdf"), "pdf");
    assert.equal(resolveFileFormatIcon("proposal.docx"), "word");
    assert.equal(resolveFileFormatIcon("budget.xlsx"), "excel");
    assert.equal(resolveFileFormatIcon("deck.pptx"), "powerpoint");
    assert.equal(resolveFileFormatIcon("metrics.csv"), "csv");
    assert.equal(resolveFileFormatIcon("README.md"), "markdown");
    assert.equal(resolveFileFormatIcon("notes.txt"), "text");
  });

  it("maps programming languages and special filenames", () => {
    assert.equal(resolveFileFormatIcon("src/app.ts"), "typescript");
    assert.equal(resolveFileFormatIcon("src/Button.tsx"), "react");
    assert.equal(resolveFileFormatIcon("index.mjs"), "javascript");
    assert.equal(resolveFileFormatIcon("main.py"), "python");
    assert.equal(resolveFileFormatIcon("analysis.ipynb"), "jupyter");
    assert.equal(resolveFileFormatIcon("Dockerfile"), "docker");
    assert.equal(resolveFileFormatIcon("Dockerfile.prod"), "docker");
    assert.equal(resolveFileFormatIcon(".gitignore"), "git");
    assert.equal(resolveFileFormatIcon("schema.graphql"), "graphql");
    assert.equal(resolveFileFormatIcon("query.sql"), "sql");
    assert.equal(resolveFileFormatIcon("diagram.mmd"), "mermaid");
    assert.equal(resolveFileFormatIcon("changes.diff"), "diff");
  });

  it("maps media, archives, and fonts", () => {
    assert.equal(resolveFileFormatIcon("logo.svg"), "svg");
    assert.equal(resolveFileFormatIcon("hero.png"), "image");
    assert.equal(resolveFileFormatIcon("podcast.mp3"), "audio");
    assert.equal(resolveFileFormatIcon("demo.mp4"), "video");
    assert.equal(resolveFileFormatIcon("release.zip"), "archive");
    assert.equal(resolveFileFormatIcon("inter.woff2"), "font");
  });

  it("falls back to MIME type when the filename has no extension", () => {
    assert.equal(resolveFileFormatIcon("download", "application/pdf"), "pdf");
    assert.equal(resolveFileFormatIcon("clip", "video/mp4"), "video");
    assert.equal(resolveFileFormatIcon("sound", "audio/wav"), "audio");
    assert.equal(resolveFileFormatIcon("unknown", "application/octet-stream"), "generic");
  });
});

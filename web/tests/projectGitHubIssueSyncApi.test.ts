import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  deleteProjectGitHubIssueSync,
  getProjectGitHubIssueSync,
  saveProjectGitHubIssueSync,
} from "../src/api.js";

const originalFetch = globalThis.fetch;

describe("project GitHub issue sync API client", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("calls GET, PUT, and DELETE on /api/v1/projects/{projectId}/github-issue-sync", async () => {
    const requests: Array<{ url: string; method: string; body: string | null }> = [];
    const active = {
      connectionId: "conn-1",
      repository: "octo/relay",
      status: "active" as const,
      lastSyncAt: "2026-12-12T10:00:00Z",
      error: null,
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      requests.push({
        url: String(input),
        method,
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (method === "PUT") return Response.json({ sync: active });
      return Response.json({ sync: null });
    }) as typeof fetch;

    const initial = await getProjectGitHubIssueSync("proj/1");
    assert.deepEqual(initial, { sync: null });

    const saved = await saveProjectGitHubIssueSync("proj/1", {
      connectionId: "conn-1",
      repository: "octo/relay",
    });
    assert.deepEqual(saved, { sync: active });

    const removed = await deleteProjectGitHubIssueSync("proj/1");
    assert.deepEqual(removed, { sync: null });

    assert.deepEqual(requests, [
      { url: "/api/v1/projects/proj%2F1/github-issue-sync", method: "GET", body: null },
      {
        url: "/api/v1/projects/proj%2F1/github-issue-sync",
        method: "PUT",
        body: JSON.stringify({ connectionId: "conn-1", repository: "octo/relay" }),
      },
      { url: "/api/v1/projects/proj%2F1/github-issue-sync", method: "DELETE", body: null },
    ]);
  });

  it("documents backfill, ongoing import, done close, and manual non-writeback in EN and ZH-CN", () => {
    const localesDir = path.join(process.cwd(), "web", "src", "i18n", "locales");
    const en = JSON.parse(readFileSync(path.join(localesDir, "en", "translation.json"), "utf8"));
    const zh = JSON.parse(readFileSync(path.join(localesDir, "zh-CN", "translation.json"), "utf8"));

    assert.match(en.project.github_sync.description, /backfills all currently open issues/i);
    assert.match(en.project.github_sync.description, /new open issues/i);
    assert.match(en.project.github_sync.description, /done/i);
    assert.match(en.project.github_sync.description, /manually imported/i);
    assert.match(en.project.github_sync.description, /locally created tasks never create or update GitHub issues/i);

    assert.match(zh.project.github_sync.description, /补导.*开放 Issue/);
    assert.match(zh.project.github_sync.description, /持续导入/);
    assert.match(zh.project.github_sync.description, /done/);
    assert.match(zh.project.github_sync.description, /手动导入.*不会回写/);
    assert.match(zh.project.github_sync.description, /本地新建任务不会创建或更新 GitHub Issue/);
  });
});

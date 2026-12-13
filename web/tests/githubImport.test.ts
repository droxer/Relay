import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { githubErrorKey, safeGitHubUrl } from "../src/lib/githubImport.js";

describe("github import helpers", () => {
  it("names known error codes and falls back for the rest", () => {
    assert.equal(githubErrorKey("github_rate_limited"), "github_import.errors.github_rate_limited");
    assert.equal(githubErrorKey("issue_needs_project"), "github_import.errors.generic");
    assert.equal(githubErrorKey(undefined), "github_import.errors.generic");
  });
  it("renders only github.com https links", () => {
    assert.equal(safeGitHubUrl("https://github.com/octo/hello/issues/1"), "https://github.com/octo/hello/issues/1");
    assert.equal(safeGitHubUrl("javascript:alert(1)"), undefined);
    assert.equal(safeGitHubUrl("https://github.com.evil.example/x"), undefined);
    assert.equal(safeGitHubUrl("http://github.com/x"), undefined);
    assert.equal(safeGitHubUrl(undefined), undefined);
  });
});

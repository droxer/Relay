import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseMentions } from "../src/lib/mentions.js";
import { projectTaskIndex, taskMatches, taskQuery, taskRanges } from "../src/lib/projectTaskReferences.js";
import type { RelayTaskListItem } from "../src/types.js";

describe("project task references", () => {
  const task = { id: "target", projectId: "one", number: 42, title: "修复登录" } as RelayTaskListItem;
  const index = projectTaskIndex("one", [
    { ...task, id: "other", number: 421, title: "Login" },
    task,
    { ...task, id: "outside", projectId: "two" },
    { ...task, id: "routine", isRoutine: true },
    { ...task, id: "gone", deletedAt: "2026-11-01" },
    { ...task, id: "legacy", number: undefined },
  ]);

  it("scopes candidates and ranks exact numbers before prefixes", () => {
    assert.deepEqual(taskMatches(index, "42").map(row => row.id), ["target", "other"]);
    assert.equal(taskMatches(index, "登录")[0].task, task);
    assert.equal(taskMatches(index, "LOGIN")[0].id, "other");
    assert.equal(taskMatches(index, "missing").length, 0);
  });

  it("opens at the caret after Chinese prose and leaves Markdown syntax alone", () => {
    assert.equal(taskQuery("请看#登录，然后", 5)?.query, "登录");
    for (const text of ["# Heading", "##", "url/#42", "doc#42", "`#42", "```ts\n#42"]) {
      assert.equal(taskQuery(text, text.length), null);
    }
  });

  it("preserves Agent routing, titles and bare numbers after a rename", () => {
    const text = "@Ada 请看#42 修复登录 和 #421 Old title，忽略 #420 #42abc";
    assert.deepEqual(parseMentions(text, [{ id: "ada", displayName: "Ada", eligible: true }]).addressAgentIds, ["ada"]);
    assert.deepEqual(taskRanges(text, index).map(({ start, end }) => text.slice(start, end)), ["#42 修复登录", "#421"]);
  });
});

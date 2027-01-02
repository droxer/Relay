import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractLeadingSkillTokens,
  leadingSkillRanges,
  splitLeadingSkillPrefix,
} from "../src/lib/skillCommands.ts";

describe("skillCommands", () => {
  it("extracts leading dollar skills with optional namespace", () => {
    assert.deepEqual(
      leadingSkillRanges("$team/review $check please review web/src/app/page.tsx"),
      [
        { start: 0, end: 12, text: "$team/review" },
        { start: 13, end: 19, text: "$check" },
      ],
    );
  });

  it("extracts leading skills after recognized leading @mentions", () => {
    assert.deepEqual(
      extractLeadingSkillTokens("@Ada @Alan $team/review $check run now", ["@Ada", "@Alan"]),
      ["$team/review", "$check"],
    );
  });

  it("stops on unrecognized leading @mentions", () => {
    assert.deepEqual(
      extractLeadingSkillTokens("@Unknown $team/review run now", ["@Ada"]),
      [],
    );
  });

  it("ignores slashes in prose, URLs, and invalid tokens", () => {
    assert.deepEqual(extractLeadingSkillTokens("Check $team/review and src/index.ts"), []);
    assert.deepEqual(extractLeadingSkillTokens("//comment /review"), []);
    assert.deepEqual(extractLeadingSkillTokens("$Team/Review $check"), []);
    assert.deepEqual(extractLeadingSkillTokens("/review"), []);
    assert.deepEqual(extractLeadingSkillTokens("\\goal"), []);
    assert.deepEqual(extractLeadingSkillTokens("$review"), ["$review"]);
    assert.deepEqual(extractLeadingSkillTokens("$$review"), []);
    assert.deepEqual(extractLeadingSkillTokens("$team//review"), []);
  });

  it("splits only the matching leading skill prefix", () => {
    assert.deepEqual(
      splitLeadingSkillPrefix(" $team/review $check check $team/review", ["$team/review", "$check"]),
      [
        { text: " ", skill: false },
        { text: "$team/review", skill: true },
        { text: " ", skill: false },
        { text: "$check", skill: true },
        { text: " check $team/review", skill: false },
      ],
    );
  });
});

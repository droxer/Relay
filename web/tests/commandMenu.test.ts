import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildCommands, filterCommands, type CommandItem } from "../src/lib/commandMenu.js";

const LABELS: Record<string, string> = {
  "nav.threads": "Threads",
  "project.projects": "Projects",
  "nav.backlog": "Backlog",
  "nav.routine": "Routines",
  "nav.agents": "Agents",
  "nav.workflows": "Workflows",
  "nav.settings": "Settings",
  "nav.channels": "Channels",
  "nav.admin": "Admin",
  "thread.new_thread": "New thread",
  "backlog.new_task": "New task",
  "command.toggle_sidebar": "Toggle sidebar",
  "command.toggle_theme": "Switch theme",
  "command.shortcuts_help": "Keyboard shortcuts",
};

const fakeT = (key: string) => LABELS[key] ?? key;

const adminCommands = buildCommands({ isAdmin: true, t: fakeT });
const userCommands = buildCommands({ isAdmin: false, t: fakeT });

describe("buildCommands", () => {
  it("gates the admin destination", () => {
    assert.ok(adminCommands.some((command) => command.id === "go:admin"));
    assert.ok(!userCommands.some((command) => command.id === "go:admin"));
    assert.ok(!userCommands.some((command) => command.label.includes("Admin")));
  });

  it("leaves the disabled channels page out of the palette", () => {
    assert.ok(!adminCommands.some((command) => command.id === "go:channels"));
    assert.ok(!userCommands.some((command) => command.id === "go:channels"));
  });

  it("offers every navigation destination with its go-to hint", () => {
    const navigate = userCommands.filter((command) => command.group === "navigate");
    assert.deepEqual(
      navigate.map((command) => command.id),
      ["go:home", "go:main", "go:projects", "go:backlog", "go:routine", "go:agents", "go:workflows", "go:skills", "go:computers", "go:settings"],
    );
    for (const command of navigate) {
      assert.match(command.hint ?? "", /^G [A-Z]$/, `${command.id} lost its go-to hint`);
    }
  });

  it("labels destinations through the nav translations", () => {
    const backlog = userCommands.find((command) => command.id === "go:backlog");
    assert.equal(backlog?.label, "Backlog");
  });

  it("includes creation and view commands", () => {
    for (const id of ["new-thread", "new-task", "toggle-sidebar", "toggle-theme", "shortcuts-help"]) {
      assert.ok(userCommands.some((command) => command.id === id), `missing ${id}`);
    }
  });

  it("shows one Settings destination and hides the sidebar command on phones", () => {
    const phone = buildCommands({ isAdmin: false, isPhone: true, t: fakeT });
    assert.deepEqual(filterCommands(phone, "settings").map((command) => command.id), ["go:settings"]);
    assert.ok(!phone.some((command) => command.id === "toggle-sidebar"));
  });
});

describe("filterCommands", () => {
  it("returns the full catalogue in group order for an empty query", () => {
    const result = filterCommands(adminCommands, "   ");
    assert.equal(result.length, adminCommands.length);
    assert.equal(result[0].group, "navigate");
    assert.equal(result.at(-1)?.group, "view");
  });

  it("ranks exact, prefix, substring, then keyword matches", () => {
    const commands: CommandItem[] = [
      { id: "new-task", group: "create", label: "Workflows", keywords: [] },
      { id: "new-thread", group: "create", label: "Workflowsync", keywords: [] },
      { id: "go:workflows", group: "navigate", label: "Go to Workflows", keywords: [] },
      { id: "toggle-theme", group: "view", label: "Appearance", keywords: ["theme", "workflows"] },
    ];
    const result = filterCommands(commands, "workflows");
    assert.deepEqual(
      result.map((command) => command.id),
      ["new-task", "new-thread", "go:workflows", "toggle-theme"],
    );
  });

  it("matches case-insensitively against localized labels and keywords", () => {
    assert.deepEqual(filterCommands(userCommands, "BACKLOG").map((c) => c.id), ["go:backlog"]);
    // "schedule" is an English keyword for the localized Routines label.
    assert.deepEqual(filterCommands(userCommands, "schedule").map((c) => c.id), ["go:routine"]);
  });

  it("finds all Workforce destinations together", () => {
    assert.deepEqual(filterCommands(userCommands, "workforce").map((command) => command.id),
      ["go:agents", "go:workflows", "go:skills"]);
    assert.deepEqual(filterCommands(userCommands, "infra").map((command) => command.id), ["go:computers"]);
  });

  it("drops non-matches entirely", () => {
    assert.deepEqual(filterCommands(adminCommands, "zzzz-nothing"), []);
  });
});

it("opens specific settings from search without expanding the default menu", () => {
  const commands = buildCommands({ isAdmin: false, isPhone: true, t: key =>
    key === "pref.appearance" ? "外观与语言" : key === "notifications.title" ? "通知" : fakeT(key),
  });
  assert.ok(!filterCommands(commands, "").some(item => item.id.startsWith("settings:")));
  for (const [query, id] of [["语言", "appearance"], ["language", "appearance"], ["通知", "notifications"],
    ["tags", "tags"], ["connections", "connections"], ["account", "account"]]) {
    assert.equal(filterCommands(commands, query)[0]?.id, `settings:${id}`);
  }
});

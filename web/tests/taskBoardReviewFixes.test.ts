import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { readStylesheet } from "./readStylesheet.ts";

function source(path: string): string {
  return readFileSync(`web/src/${path}`, "utf8");
}

const backlogPage = source("components/BacklogPage.tsx");
const routinesPage = source("components/RoutinesPage.tsx");
const routineChrome = source("components/task-board/RoutineChrome.tsx");

const routineRecords = source("components/task-board/RoutineRecords.tsx");
const taskDrawer = source("components/task-board/TaskDrawer.tsx");
const taskDrawerStyles = source("styles/task-drawer.css");
const listSortStyles = source("styles/list-sort.css");
const recordStyles = readStylesheet("web/src/styles/task-record.css");

describe("task board review regressions", () => {
  it("hydrates persisted views after the deterministic first render", () => {
    assert.match(backlogPage, /useState<BacklogView>\("list"\)/);
    // Restored once the client owns the tree — never while hydrating.
    assert.match(backlogPage, /useKeyChange\(mounted, \(isMounted\) => \{\s*if \(isMounted\) \{\s*setView\(parseBacklogView\(null\)\)/);
  });

  it("limits backlog selection to records rendered on the current list or lane pages", () => {
    assert.match(backlogPage, /const visibleTasks = view === "list" \? listPage\.items : TASK_FLOW_STAGES\.flatMap\(\(status\) => pagedLanes\[status\]\.items\)/);
    assert.doesNotMatch(backlogPage, /const visibleTasks = view === "list"[\s\S]{0,120}: filteredTasks/);
  });

  it("keeps card actions off the tile and the record drawer's always visible", () => {
    // The hover-revealed card action bar is gone — it hid the card's own
    // facts on hover and vanished entirely on coarse pointers. The tile
    // carries no actions; the record drawer's toolbar is plain layout with
    // no opacity gate, so every pointer sees the same controls.
    assert.doesNotMatch(taskDrawerStyles, /backlog-task-actions/);
    assert.doesNotMatch(taskDrawerStyles, /task-peek/);
    assert.match(recordStyles, /\.record-drawer-toolbar\s*\{[^}]*display:\s*flex/);
    assert.doesNotMatch(recordStyles, /\.record-drawer-toolbar\s*\{[^}]*opacity:\s*0/);
  });

  it("offers the same exact routine states that records display", () => {
    assert.match(routineChrome, /ROUTINE_STATE_ORDER\.map\(\(state\) =>/);
    assert.doesNotMatch(routineChrome, /value: "enabled"|value: "disabled"/);
  });

  it("gives the routine board one view and one sort grammar", () => {
    // The card grid is gone: the routine board is the list, so there is no
    // view toggle, no stored view preference, and no state sort option that
    // no column header could show.
    assert.doesNotMatch(routinesPage, /RoutineViewToggle|parseRoutineView|RoutineCard/);
    assert.doesNotMatch(routineChrome, /RoutineViewToggle|ROUTINE_VIEW_STORAGE_KEY/);
    assert.doesNotMatch(routinesPage, /key: "state"/);
    // Sorting has to stay reachable exactly where the column headers stop
    // being rendered — the same 820 tier the backlog list restacks at.
    assert.match(listSortStyles, /@media \(max-width: 820px\) \{[\s\S]{0,240}\.routine-page \.list-sort-menu \{ display: flex; \}/);
  });

  it("shows pending feedback and blocks duplicate starts", () => {
    // The backlog list's compact rows carry no start button — starts there
    // happen from the record drawer or a lane drop — so the pending-feedback
    // guarantee is asserted on the routine board, which keeps row actions.
    assert.match(routinesPage, /startTaskMutation\.isPending/);
    assert.match(routinesPage, /startTaskMutation\.variables\?\.taskId/);
    assert.match(routinesPage, /if \(readOnly \|\| startInFlight\.current\) return/);
    assert.match(routineRecords, /loading=\{starting\}/);
  });

  it("uses the issue's ref as drawer identity on both boards", () => {
    assert.match(backlogPage, /taskRef\(\{ id: form\.id, number: form\.number \}\)/);
    assert.match(routinesPage, /taskRef\(\{ id: form\.id, number: form\.number, isRoutine: true \}\)/);
    assert.match(taskDrawer, /subtitleMono=\{Boolean\(form\.id\)\}/);
  });
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import {
  batchOutcome,
  EMPTY_TASK_SELECTION,
  pruneSelection,
  selectedTasks,
  selectionCheckState,
  selectRange,
  toggleAllSelected,
  toggleSelected,
} from "../src/lib/taskSelection.js";

describe("task selection", () => {
  it("toggles a record without mutating the previous selection", () => {
    const first = toggleSelected(EMPTY_TASK_SELECTION, "task_a");
    const second = toggleSelected(first, "task_b");
    const third = toggleSelected(second, "task_a");

    assert.deepEqual([...first], ["task_a"]);
    assert.deepEqual([...second], ["task_a", "task_b"]);
    assert.deepEqual([...third], ["task_b"]);
    assert.equal(EMPTY_TASK_SELECTION.size, 0);
  });

  it("drops records that are no longer on screen", () => {
    const selection = new Set(["task_a", "task_b", "task_c"]);
    assert.deepEqual([...pruneSelection(selection, ["task_b", "task_d"])], ["task_b"]);
  });

  it("keeps the same selection object when everything is still visible", () => {
    const selection = new Set(["task_a"]);
    assert.equal(pruneSelection(selection, ["task_a", "task_b"]), selection);
  });

  it("reports none, some, and all against the visible records", () => {
    const visible = ["task_a", "task_b"];
    assert.equal(selectionCheckState(EMPTY_TASK_SELECTION, visible), "none");
    assert.equal(selectionCheckState(new Set(["task_a"]), visible), "some");
    assert.equal(selectionCheckState(new Set(["task_a", "task_b"]), visible), "all");
    // A selection made of hidden records reads as none, not as some.
    assert.equal(selectionCheckState(new Set(["task_z"]), visible), "none");
    assert.equal(selectionCheckState(new Set(["task_a"]), []), "none");
  });

  it("selects every visible record, then clears on the second toggle", () => {
    const visible = ["task_a", "task_b"];
    const all = toggleAllSelected(EMPTY_TASK_SELECTION, visible);
    assert.deepEqual([...all], visible);
    assert.deepEqual([...toggleAllSelected(all, visible)], []);
    // A partial selection completes rather than clearing.
    assert.deepEqual([...toggleAllSelected(new Set(["task_a"]), visible)], visible);
  });

  it("returns the selected records in render order", () => {
    const tasks = [{ id: "task_a" }, { id: "task_b" }, { id: "task_c" }];
    assert.deepEqual(selectedTasks(tasks, new Set(["task_c", "task_a"])), [{ id: "task_a" }, { id: "task_c" }]);
  });

  it("selects or clears a contiguous range with Shift+click", () => {
    const visible = ["task_a", "task_b", "task_c", "task_d"];
    const forward = selectRange(new Set(["task_a"]), visible, "task_a", "task_c");
    assert.deepEqual([...forward], ["task_a", "task_b", "task_c"]);

    const backward = selectRange(new Set(["task_d"]), visible, "task_d", "task_b");
    assert.deepEqual([...backward], ["task_d", "task_b", "task_c"]);

    // Clicking an already-checked target unchecks the entire range.
    const cleared = selectRange(new Set(visible), visible, "task_b", "task_c");
    assert.deepEqual([...cleared], ["task_a", "task_d"]);

    // Missing anchor falls back to toggling the clicked item.
    const fallback = selectRange(EMPTY_TASK_SELECTION, visible, "task_missing", "task_b");
    assert.deepEqual([...fallback], ["task_b"]);
  });

  it("splits a settled batch into what went and what refused", () => {
    const outcome = batchOutcome(["task_a", "task_b", "task_c"], [
      { status: "fulfilled", value: undefined },
      { status: "rejected", reason: new Error("active work") },
      { status: "fulfilled", value: undefined },
    ]);

    assert.deepEqual(outcome.succeeded, ["task_a", "task_c"]);
    assert.equal(outcome.failed.length, 1);
    assert.equal(outcome.failed[0].id, "task_b");
  });
});

describe("batch delete surface", () => {
  it("confirms the batch and only unselects what actually deleted", async () => {
    for (const page of ["BacklogPage", "RoutinesPage"]) {
      const source = await readFile(resolve(`web/src/components/${page}.tsx`), "utf8");
      assert.match(source, /deleteTasksMutation\.mutateAsync/, `${page} must delete through the batch mutation`);
      assert.match(source, /tone: "danger"/, `${page} must confirm a batch delete`);
      assert.match(source, /for \(const id of succeeded\) next\.delete\(id\)/, `${page} must keep failed records selected`);
      assert.match(source, /<TaskSelectionBar/, `${page} must offer the batch action bar`);
    }
  });

  it("acts only on records the board is still showing", async () => {
    for (const page of ["BacklogPage", "RoutinesPage"]) {
      const source = await readFile(resolve(`web/src/components/${page}.tsx`), "utf8");
      assert.match(source, /pruneSelection\(selection, visibleIds\)/, `${page} must prune its selection`);
      assert.match(source, /selectedTasks\(filteredTasks, visibleSelection\)/, `${page} must delete only visible records`);
    }
  });

  it("wires batch update actions into tasks, project tasks, and automations", async () => {
    for (const page of ["BacklogPage", "IssuesPage", "RoutinesPage"]) {
      const source = await readFile(resolve(`web/src/components/${page}.tsx`), "utf8");
      assert.match(source, /useBatchUpdateTasksMutation/, `${page} must use the shared batch update mutation`);
      assert.match(source, /selectRange\(/, `${page} must support Shift+click range selection`);
    }
    const routines = await readFile(resolve("web/src/components/RoutinesPage.tsx"), "utf8");
    assert.match(routines, /<BatchRoutineStateButtons/, "RoutinesPage must offer enable/pause batch controls");
    assert.match(routines, /<BatchTagsPopover/, "RoutinesPage must offer batch tags");
    const issues = await readFile(resolve("web/src/components/IssuesPage.tsx"), "utf8");
    assert.match(issues, /<BatchStatusMenu/, "IssuesPage must offer batch status");
    assert.match(issues, /<BatchTagsPopover/, "IssuesPage must offer batch tags");
    assert.match(issues, /<BatchDueMenu/, "IssuesPage must offer batch due date");
    const backlog = await readFile(resolve("web/src/components/BacklogPage.tsx"), "utf8");
    assert.match(backlog, /<BatchStatusMenu/, "BacklogPage must offer batch status");
    assert.match(backlog, /<BatchTagsPopover/, "BacklogPage must offer batch tags");
    assert.match(backlog, /<BatchDueMenu/, "BacklogPage must offer batch due date");
  });

  it("provides complete batch copy in every locale", async () => {
    type BulkCopy = {
      delete_selected?: string;
      bulk_delete_title_one?: string;
      bulk_delete_title_other?: string;
      bulk_delete_body_one?: string;
      bulk_delete_body_other?: string;
      toast_bulk_deleted_one?: string;
      toast_bulk_deleted_other?: string;
    };

    for (const locale of ["en", "zh-CN"]) {
      const path = resolve(`web/src/i18n/locales/${locale}/translation.json`);
      const translation = JSON.parse(await readFile(path, "utf8")) as {
        backlog?: BulkCopy & { select_task?: string; select_all_tasks?: string; selected_one?: string; selected_other?: string; clear_selection?: string };
        routine?: BulkCopy & { select_routine?: string; select_all_routines?: string };
      };

      // i18next plural categories differ per locale: zh-CN resolves every
      // count to "other", so only the forms a locale actually renders exist.
      const pluralForms = locale === "zh-CN" ? (["other"] as const) : (["one", "other"] as const);
      for (const section of [translation.backlog, translation.routine]) {
        assert.ok(section?.delete_selected, `${locale} is missing a batch delete action`);
        for (const form of pluralForms) {
          assert.ok(section?.[`bulk_delete_title_${form}` as keyof BulkCopy], `${locale} is missing batch delete titles (${form})`);
          assert.ok(section?.[`toast_bulk_deleted_${form}` as keyof BulkCopy], `${locale} is missing batch delete feedback (${form})`);
        }
        assert.match(section?.bulk_delete_body_other ?? "", /\{\{count\}\}/, `${locale} batch copy must name the count`);
      }
      assert.ok(translation.backlog?.select_task, `${locale} is missing a task checkbox label`);
      assert.ok(translation.backlog?.select_all_tasks, `${locale} is missing a select-all label`);
      assert.ok(translation.backlog?.clear_selection, `${locale} is missing a clear-selection label`);
      for (const form of pluralForms) {
        assert.ok(translation.backlog?.[`selected_${form}` as "selected_one" | "selected_other"], `${locale} is missing the selection count (${form})`);
      }
      assert.ok(translation.routine?.select_routine, `${locale} is missing a routine checkbox label`);
      assert.ok(translation.routine?.select_all_routines, `${locale} is missing a routine select-all label`);
    }
    for (const locale of ["en", "zh-CN", "zh-TW"]) {
      const path = resolve(`web/src/i18n/locales/${locale}/translation.json`);
      const translation = JSON.parse(await readFile(path, "utf8")) as {
        backlog?: Record<string, string>;
        issues?: Record<string, string>;
        routine?: Record<string, string>;
      };
      for (const key of [
        "batch_status",
        "batch_priority",
        "batch_assign",
        "batch_unassign",
        "batch_assign_partial",
        "batch_no_eligible",
        "batch_tags",
        "batch_tags_add",
        "batch_tags_input_label",
        "batch_tags_placeholder",
        "batch_tags_current",
        "batch_tags_suggestions",
        "batch_tags_apply_all",
        "batch_tags_readonly",
        "batch_tags_partial_other",
        "batch_due",
        "error_github_read_only",
        "toast_bulk_skipped",
      ]) {
        assert.ok(translation.backlog?.[key], `${locale} is missing backlog.${key}`);
      }
      for (const key of ["batch_enable", "batch_pause"]) {
        assert.ok(translation.routine?.[key], `${locale} is missing routine.${key}`);
      }
      for (const key of ["update_failed", "retry_update"]) {
        assert.ok(translation.issues?.[key], `${locale} is missing issues.${key}`);
      }
    }
  });
});

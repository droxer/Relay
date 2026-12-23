import { useCallback, useMemo, useState } from "react";
import {
  EMPTY_TASK_SELECTION, pruneSelection, selectedTasks, selectionCheckState,
  selectRange, toggleAllSelected, toggleSelected, type TaskSelection,
} from "../lib/taskSelection";

interface Selection {
  ids: TaskSelection;
  anchor: string | null;
}

const empty: Selection = { ids: EMPTY_TASK_SELECTION, anchor: null };

export function useTaskSelection<T extends { id: string }>(tasks: readonly T[], visibleIds: readonly string[]) {
  const [selection, setSelection] = useState(empty);
  const visibleSelection = useMemo(() => pruneSelection(selection.ids, visibleIds), [selection.ids, visibleIds]);
  const selected = useMemo(() => selectedTasks(tasks, visibleSelection), [tasks, visibleSelection]);

  const toggleTaskSelect = useCallback((taskId: string, shiftKey = false) => {
    if (!visibleIds.includes(taskId)) return;
    setSelection(({ ids, anchor }) => ({
      ids: shiftKey ? selectRange(ids, visibleIds, anchor, taskId) : toggleSelected(ids, taskId),
      anchor: taskId,
    }));
  }, [visibleIds]);

  function toggleAll() {
    setSelection(({ ids }) => ({ ids: toggleAllSelected(ids, visibleIds), anchor: null }));
  }

  function dropFromSelection(succeeded: readonly string[]) {
    setSelection(({ ids, anchor }) => {
      const next = new Set(ids);
      for (const id of succeeded) next.delete(id);
      return { ids: next, anchor: anchor && next.has(anchor) ? anchor : null };
    });
  }

  return {
    visibleSelection, selected, toggleTaskSelect, toggleAll, dropFromSelection,
    checkState: selectionCheckState(visibleSelection, visibleIds),
    clearSelection: () => setSelection(empty),
  };
}

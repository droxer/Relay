import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useTaskSelection } from "../src/hooks/useTaskSelection";

const tasks = ["a", "b", "c", "locked"].map(id => ({ id }));

it("uses the previous click as the range anchor even when updates are batched", () => {
  const { result } = renderHook(() => useTaskSelection(tasks, ["a", "b", "c"]));
  act(() => {
    result.current.toggleTaskSelect("a");
    result.current.toggleTaskSelect("c", true);
    result.current.toggleTaskSelect("locked");
  });
  expect(result.current.checkState).toBe("all");
  expect(result.current.selected).toEqual(tasks.slice(0, 3));
  act(() => {
    result.current.clearSelection();
    result.current.toggleTaskSelect("a", true);
  });
  expect(result.current.selected).toEqual([tasks[0]]);
});

it("leaves failures selected and excludes records hidden by a filter", () => {
  const { result, rerender } = renderHook(ids => useTaskSelection(tasks, ids), { initialProps: ["a", "b", "c"] });
  act(() => result.current.toggleAll());
  act(() => result.current.dropFromSelection(["b"]));
  expect(result.current.checkState).toBe("some");
  rerender(["a", "b"]);
  expect(result.current.selected).toEqual([tasks[0]]);
});

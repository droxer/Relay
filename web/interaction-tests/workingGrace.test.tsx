import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWorkingGrace } from "../src/hooks/useWorkingGrace";

describe("useWorkingGrace", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds true for the grace window after active flips false", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ active, key }) => useWorkingGrace(active, 5000, key),
      { initialProps: { active: true, key: "thread-1" } },
    );

    expect(result.current).toBe(true);

    rerender({ active: false, key: "thread-1" });
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(false);
  });

  it("clears immediately when switching threads (resetKey changes)", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ active, key }) => useWorkingGrace(active, 5000, key),
      { initialProps: { active: true, key: "thread-1" } },
    );

    rerender({ active: false, key: "thread-2" });
    expect(result.current).toBe(false);
  });
});

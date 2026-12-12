import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useStreamingAnnouncement, useSmoothStreamingText } from "../src/hooks/useSmoothStreamingText";

it("reveals the latest appended target and cancels frame work on unmount", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  const { result, rerender, unmount } = renderHook(({ text }) => useSmoothStreamingText(text, true), { initialProps: { text: "hello" } });
  expect(result.current).toBe("");
  rerender({ text: "hello world" });
  act(() => vi.advanceTimersByTime(2_000));
  expect(result.current).toBe("hello world");
  rerender({ text: "hello world more" });
  unmount();
  expect(cancel).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("settles corrected and completed output immediately", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const { result, rerender } = renderHook(({ text, streaming }) => useSmoothStreamingText(text, streaming), { initialProps: { text: "Original", streaming: false } });
  expect(result.current).toBe("Original");
  rerender({ text: "Corrected", streaming: true });
  expect(result.current).toBe("Corrected");
  rerender({ text: "Corrected and complete", streaming: false });
  expect(result.current).toBe("Corrected and complete");
});

it("clears an old announcement when a new stream starts", () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHook(({ text, streaming }) => useStreamingAnnouncement(text, streaming), { initialProps: { text: "First", streaming: true } });
  act(() => vi.advanceTimersByTime(600));
  expect(result.current.delta).toBe("First");
  rerender({ text: "First", streaming: false });
  rerender({ text: "Second", streaming: true });
  expect(result.current.delta).toBe("");
  act(() => vi.advanceTimersByTime(600));
  expect(result.current.delta).toBe("Second");
});

it("announces continuous output on schedule and flushes the unsaid suffix on completion", () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHook(({ text, live }) => useStreamingAnnouncement(text, live), {
    initialProps: { text: "One", live: true },
  });
  act(() => vi.advanceTimersByTime(400));
  rerender({ text: "One two", live: true });
  act(() => vi.advanceTimersByTime(200));
  expect(result.current.delta).toBe("One two");
  rerender({ text: "One two three", live: true });
  act(() => vi.advanceTimersByTime(600));
  expect(result.current.delta).toBe(" three");
  rerender({ text: "One two three four", live: true });
  rerender({ text: "One two three four!", live: false });
  expect(result.current.delta).toBe(" four!");
  expect(vi.getTimerCount()).toBe(0);
});

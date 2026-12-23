import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCopyFeedback } from "../src/hooks/useCopyFeedback";

const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const legacy = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  vi.useRealTimers();
  if (original) Object.defineProperty(navigator, "clipboard", original);
  else Reflect.deleteProperty(navigator, "clipboard");
  if (legacy) Object.defineProperty(document, "execCommand", legacy);
  else Reflect.deleteProperty(document, "execCommand");
});

it("keeps the latest successful copy when an older write finishes late", async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<void>();
  const writeText = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { result } = renderHook(() => useCopyFeedback(100));
  const pending = result.current.copy("unix", "command one");
  await act(() => result.current.copy("windows", "command two"));
  first.resolve();
  await act(() => pending);
  expect(result.current.copiedField).toBe("windows");
  act(() => { vi.advanceTimersByTime(80); });
  await act(() => result.current.copy("windows", "command two"));
  act(() => { vi.advanceTimersByTime(80); });
  expect(result.current.copiedField).toBe("windows");
  act(() => { vi.advanceTimersByTime(20); });
  expect(result.current.copiedField).toBeNull();
});

it.each([false, true])("cleans up a denied legacy copy (throws %s)", async (throws) => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  Object.defineProperty(document, "execCommand", { configurable: true, value: () => {
    if (throws) throw new Error("Denied");
    return false;
  } });
  const { result } = renderHook(() => useCopyFeedback());
  await act(() => result.current.copy("token", "private value"));
  expect(result.current.copiedField).toBeNull();
  expect(document.querySelector("textarea")).toBeNull();
});

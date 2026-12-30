import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useTranscriptWindow } from "../src/hooks/useTranscriptWindow";

const readingPosition = { hold: () => {}, keep: () => {} };

it("opens on the latest page and keeps mounted turns through a large catch-up", () => {
  const view = renderHook(
    ({ total, eventStart, hasEvents }) => useTranscriptWindow("thread", total, eventStart, hasEvents, readingPosition),
    { initialProps: { total: 1, eventStart: 0, hasEvents: false } },
  );

  view.rerender({ total: 100, eventStart: 5, hasEvents: true });
  expect(view.result.current.start).toBe(60);

  view.rerender({ total: 180, eventStart: 5, hasEvents: true });
  expect(view.result.current.start).toBe(60);
});

it("reveals a parallel reply above the current transcript window on demand", () => {
  const view = renderHook(() => useTranscriptWindow("thread", 100, 0, true, readingPosition, true));
  expect(view.result.current.start).toBe(60);
  act(() => view.result.current.reveal(34));
  expect(view.result.current.start).toBe(34);
  act(() => view.result.current.reveal(70));
  expect(view.result.current.start).toBe(34);
});

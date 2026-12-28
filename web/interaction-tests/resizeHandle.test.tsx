import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ResizeHandle } from "../src/components/ui/ResizeHandle";

const clamp = (width: number, max: number) => Math.max(240, Math.min(max, Math.round(width)));

function renderHandle(overrides?: {
  onResize?: (width: number, commit: boolean) => void;
  onResizeActive?: (active: boolean) => void;
}) {
  const onResize = overrides?.onResize ?? vi.fn();
  const onResizeActive = overrides?.onResizeActive ?? vi.fn();
  render(
    <ResizeHandle
      className="test-resize"
      label="Resize panel"
      width={320}
      min={240}
      max={480}
      defaultWidth={320}
      clamp={clamp}
      ceiling={() => 480}
      onResize={onResize}
      onResizeActive={onResizeActive}
    />,
  );
  return {
    handle: screen.getByRole("separator", { name: "Resize panel" }),
    onResize,
    onResizeActive,
  };
}

function pointerEvent(type: string, init: { pointerId: number; clientX?: number }) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, clientX: init.clientX });
  // jsdom's PointerEvent shim extends MouseEvent and ignores pointerId in its constructor.
  Object.defineProperty(event, "pointerId", { value: init.pointerId });
  return event;
}

describe("ResizeHandle", () => {
  it("commits on pointerup and tracks window moves even if pointer capture throws", () => {
    const { handle, onResize, onResizeActive } = renderHandle();
    handle.setPointerCapture = () => {
      throw new DOMException("No capture", "NotFoundError");
    };

    fireEvent(handle, pointerEvent("pointerdown", { pointerId: 1, clientX: 320 }));
    fireEvent(window, pointerEvent("pointermove", { pointerId: 1, clientX: 360 }));
    fireEvent(window, pointerEvent("pointerup", { pointerId: 1, clientX: 380 }));

    expect(onResize).toHaveBeenCalledWith(360, false);
    expect(onResize).toHaveBeenLastCalledWith(380, true);
    expect(onResizeActive).toHaveBeenNthCalledWith(1, true);
    expect(onResizeActive).toHaveBeenLastCalledWith(false);
  });

  it("commits the last moved width when pointer capture is lost mid-drag", () => {
    const { handle, onResize, onResizeActive } = renderHandle();
    handle.setPointerCapture = vi.fn();

    fireEvent(handle, pointerEvent("pointerdown", { pointerId: 2, clientX: 320 }));
    fireEvent(window, pointerEvent("pointermove", { pointerId: 2, clientX: 375 }));
    fireEvent(handle, pointerEvent("lostpointercapture", { pointerId: 2 }));
    fireEvent(window, pointerEvent("pointerup", { pointerId: 2, clientX: 390 }));

    expect(onResize).toHaveBeenCalledWith(375, false);
    expect(onResize).toHaveBeenCalledWith(375, true);
    expect(onResize).not.toHaveBeenCalledWith(390, true);
    expect(onResizeActive).toHaveBeenLastCalledWith(false);
  });

  it("does not commit when pointer capture is lost before any move", () => {
    const { handle, onResize } = renderHandle();
    handle.setPointerCapture = vi.fn();

    fireEvent(handle, pointerEvent("pointerdown", { pointerId: 3, clientX: 320 }));
    fireEvent(handle, pointerEvent("lostpointercapture", { pointerId: 3 }));

    expect(onResize).not.toHaveBeenCalled();
  });

  it("does not commit on explicit pointercancel", () => {
    const { handle, onResize, onResizeActive } = renderHandle();
    handle.setPointerCapture = vi.fn();

    fireEvent(handle, pointerEvent("pointerdown", { pointerId: 4, clientX: 320 }));
    fireEvent(window, pointerEvent("pointermove", { pointerId: 4, clientX: 365 }));
    fireEvent(handle, pointerEvent("pointercancel", { pointerId: 4 }));
    fireEvent(window, pointerEvent("pointerup", { pointerId: 4, clientX: 365 }));

    expect(onResize).toHaveBeenCalledWith(365, false);
    expect(onResize).not.toHaveBeenCalledWith(expect.anything(), true);
    expect(onResizeActive).toHaveBeenLastCalledWith(false);
  });

  it("cancels on synthetic pointercancel with default pointerId 0 during an active drag", () => {
    const { handle, onResize, onResizeActive } = renderHandle();
    handle.setPointerCapture = vi.fn();

    fireEvent(handle, pointerEvent("pointerdown", { pointerId: 1, clientX: 320 }));
    fireEvent(window, pointerEvent("pointermove", { pointerId: 1, clientX: 314 }));
    // Playwright's handle.dispatchEvent("pointercancel") defaults pointerId to 0.
    fireEvent(handle, pointerEvent("pointercancel", { pointerId: 0 }));
    fireEvent(window, pointerEvent("pointerup", { pointerId: 1, clientX: 314 }));

    expect(onResize).toHaveBeenCalledWith(314, false);
    expect(onResize).not.toHaveBeenCalledWith(expect.anything(), true);
    expect(onResizeActive).toHaveBeenLastCalledWith(false);
  });

  it("ignores move and up events from other pointers", () => {
    const { handle, onResize } = renderHandle();
    handle.setPointerCapture = vi.fn();

    fireEvent(handle, pointerEvent("pointerdown", { pointerId: 5, clientX: 320 }));
    fireEvent(window, pointerEvent("pointermove", { pointerId: 9, clientX: 450 }));
    fireEvent(window, pointerEvent("pointerup", { pointerId: 9, clientX: 450 }));
    fireEvent(window, pointerEvent("pointerup", { pointerId: 5, clientX: 350 }));

    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(350, true);
  });
});

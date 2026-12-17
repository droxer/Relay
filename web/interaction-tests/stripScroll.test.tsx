import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { expect, it, vi } from "vitest";
import { useStripScroll } from "../src/hooks/useStripScroll";

it("waits for lazy strip paint without scrolling the page, then reveals the active tab within its own scroller", () => {
  const callbacks: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  const scrollIntoView = vi.fn();
  vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  function Strip() {
    const ref = useRef<HTMLDivElement>(null);
    useStripScroll(ref, "selected");
    return <div ref={ref}><button data-active="true">Selected</button></div>;
  }
  const view = render(<Strip />);
  try {
    expect(scrollIntoView).not.toHaveBeenCalled();
    const strip = view.container.firstElementChild as HTMLElement;
    strip.style.overflowX = "auto";
    Object.defineProperties(strip, { scrollWidth: { value: 600 }, clientWidth: { value: 200 } });
    strip.getBoundingClientRect = () => ({ left: 0, right: 200, width: 200 } as DOMRect);
    strip.firstElementChild!.getBoundingClientRect = () => ({ left: 450, right: 550, width: 100 } as DOMRect);
    act(() => callbacks.forEach(callback => callback()));
    expect(strip.scrollLeft).toBe(400);
    expect(scrollIntoView).not.toHaveBeenCalled();
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
    view.unmount();
  }
});

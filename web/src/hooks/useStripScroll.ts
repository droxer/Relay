"use client";

import { useEffect, type RefObject } from "react";

/** How far the edge fade reaches into a strip, in px (section-rail.css). */
const EDGE_FADE_PX = 48;

function isHorizontalScroller(element: HTMLElement): boolean {
  const { overflowX } = getComputedStyle(element);
  return (overflowX === "auto" || overflowX === "scroll") && element.scrollWidth > element.clientWidth + 1;
}

/** The element that scrolls `from` sideways: itself or its nearest ancestor. */
function horizontalScroller(from: HTMLElement): HTMLElement | null {
  for (let node: HTMLElement | null = from; node; node = node.parentElement) {
    if (isHorizontalScroller(node)) return node;
  }
  return null;
}

function stripList(strip: HTMLElement): Element {
  // SectionNav wraps its chips in a list. A TabsList holds its tabs directly.
  const first = strip.firstElementChild;
  return first?.tagName === "UL" ? first : strip;
}

/** Track overflowing items separately from scrollable padding. */
function stripEdges(strip: HTMLElement, scroller = strip) {
  const list = stripList(strip);
  const left = scroller.getBoundingClientRect().left + scroller.clientLeft;
  const right = left + scroller.clientWidth;
  const first = list.firstElementChild?.getBoundingClientRect();
  const last = list.lastElementChild?.getBoundingClientRect();
  return {
    left,
    right,
    moreStart: !!first && first.left < left - 1,
    moreEnd: !!last && last.right > right + 1,
  };
}

/**
 * Keep the selection clear of a strip's edge fades when the selection or
 * layout changes. Scrolling by hand only updates the fades.
 */
export function useStripScroll(ref: RefObject<HTMLElement | null>, activeKey: unknown, activeSelector = '[data-active="true"]') {
  useEffect(() => {
    const strip = ref.current;
    if (!strip) return;
    const updateEdges = () => {
      const { moreStart, moreEnd } = stripEdges(strip);
      strip.toggleAttribute("data-more-start", moreStart);
      strip.toggleAttribute("data-more-end", moreEnd);
    };
    const revealActive = () => {
      const active = strip.querySelector<HTMLElement>(activeSelector);
      if (!active) return;
      const scroller = horizontalScroller(strip);
      // Lazy feature paint can arrive after the list mounts. Wait for its
      // ResizeObserver instead of scrolling an unrelated page ancestor.
      if (!scroller) return;
      const { left, right, moreStart, moreEnd } = stripEdges(strip, scroller);
      const width = scroller.clientWidth;
      const item = active.getBoundingClientRect();
      const visible = item.left >= left + (moreStart ? EDGE_FADE_PX : 0)
        && item.right <= right - (moreEnd ? EDGE_FADE_PX : 0);
      if (visible) return;
      // Centre the selection where possible, so a neighbouring count doesn't
      // become the only visible part of a chip at the edge.
      const centre = scroller.scrollLeft + item.left - left - (width - item.width) / 2;
      const offset = Math.max(0, Math.min(centre, scroller.scrollWidth - width));
      if (Math.abs(scroller.scrollLeft - offset) > 1) scroller.scrollLeft = offset;
    };

    revealActive();
    updateEdges();
    strip.addEventListener("scroll", updateEdges, { passive: true });

    // A translated label or a count can change the positions of later items
    // even when the strip itself is still the same width.
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      revealActive();
      updateEdges();
    }) : null;
    const mutations = resize && typeof MutationObserver === "function" ? new MutationObserver(() => observeItems()) : null;
    const observeItems = () => {
      if (!resize) return;
      const list = stripList(strip);
      resize.disconnect();
      resize.observe(strip);
      for (const item of list.children) resize.observe(item);
      mutations?.disconnect();
      mutations?.observe(strip, { childList: true });
      if (strip !== list) mutations?.observe(list, { childList: true });
    };
    observeItems();
    return () => {
      strip.removeEventListener("scroll", updateEdges);
      resize?.disconnect();
      mutations?.disconnect();
    };
  }, [ref, activeKey, activeSelector]);
}

import { useEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
import { OVERLAY_TAKEOVER_QUERY } from "../lib/breakpoints";
import { useMediaQuery } from "./useMediaQuery";

export function useLongPress(enabled: boolean) {
  const compact = useMediaQuery(`${OVERLAY_TAKEOVER_QUERY}, (hover: none), (pointer: coarse)`);
  const active = enabled && compact;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);

  if (!active && open) setOpen(false);
  useEffect(() => () => cancel.current?.(), [active]);

  // A touch click can be retargeted to the newly mounted backdrop or even
  // an action under the finger. Cancel it at the original touch target.
  useEffect(() => {
    const row = trigger.current;
    if (!open || !row) return;
    function end(event: TouchEvent) {
      if (event.cancelable) event.preventDefault();
    }
    row.addEventListener("touchend", end, { passive: false });
    return () => row.removeEventListener("touchend", end);
  }, [open]);

  function show() {
    cancel.current?.();
    suppressClick.current = true;
    setOpen(true);
  }

  const handlers: ButtonHTMLAttributes<HTMLButtonElement> = active ? {
    "aria-haspopup": "dialog",
    "aria-expanded": open,
    "aria-keyshortcuts": "Shift+F10",
    onPointerDown(event) {
      cancel.current?.();
      suppressClick.current = false;
      if (event.button !== 0 || event.isPrimary === false) return;
      const { pointerId, clientX, clientY } = event;
      const controller = new AbortController();
      const options = { capture: true, passive: true, signal: controller.signal };
      const timer = window.setTimeout(show, 450);
      function stop() {
        window.clearTimeout(timer);
        controller.abort();
        cancel.current = null;
      }
      cancel.current = stop;
      window.addEventListener("blur", stop, { signal: controller.signal });
      window.addEventListener("pointermove", (move) => {
        if (move.pointerId === pointerId && Math.hypot(move.clientX - clientX, move.clientY - clientY) > 10) stop();
      }, options);
      for (const type of ["scroll", "pointerdown", "pointerup", "pointercancel"]) {
        window.addEventListener(type, stop, options);
      }
    },
    onContextMenu(event) {
      event.preventDefault();
      show();
    },
    onKeyDown(event) {
      suppressClick.current = false;
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        show();
      }
    },
    onClickCapture(event) {
      if (!suppressClick.current) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  } : {};

  return { compact, trigger, handlers, open: active && open, setOpen };
}

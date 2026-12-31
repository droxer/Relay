import { useEffect, useState } from "react";

// iOS Safari ignores `interactive-widget=resizes-content`, so a fixed 100dvh
// shell overflows behind the software keyboard and scrolls the topbar out of
// view. When the visual viewport shrinks well below window.innerHeight (by
// >80px, distinguishing a software keyboard from collapsing browser chrome),
// track its exact pixel height so `.messenger-shell` fits above the keyboard.
const KEYBOARD_THRESHOLD_PX = 80;

export function useVisualViewportHeight(active: boolean): number | null {
  const [height, setHeight] = useState<number | null>(null);

  useEffect(() => {
    if (!active || typeof window === "undefined") {
      if (typeof document !== "undefined") {
        document.documentElement.style.removeProperty("--vvh");
      }
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;

    const root = document.documentElement;
    const sync = () => {
      const keyboardOpen = window.innerHeight - vv.height > KEYBOARD_THRESHOLD_PX;
      if (keyboardOpen) {
        const next = Math.round(vv.height);
        setHeight(next);
        root.style.setProperty("--vvh", `${next}px`);
        if (vv.offsetTop > 0) {
          window.scrollTo(0, 0);
        }
      } else {
        setHeight(null);
        root.style.removeProperty("--vvh");
      }
    };

    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      root.style.removeProperty("--vvh");
    };
  }, [active]);

  return active ? height : null;
}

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
    if (!active || typeof window === "undefined") return;
    const vv = window.visualViewport;
    if (!vv) return;

    const sync = () => {
      const keyboardOpen = window.innerHeight - vv.height > KEYBOARD_THRESHOLD_PX;
      if (keyboardOpen) {
        setHeight(Math.round(vv.height));
        if (vv.offsetTop > 0) {
          window.scrollTo(0, 0);
        }
      } else {
        setHeight(null);
      }
    };

    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
    };
  }, [active]);

  return active ? height : null;
}

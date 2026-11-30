"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { useClientMounted } from "@/hooks/useClientMounted";
import { useKeyChange } from "@/hooks/useKeyChange";
import { readSectionRailWidth, writeSectionRailWidth, type SectionRail } from "@/lib/appStorage";
import { ResizeHandle } from "./ui/ResizeHandle";

const DEFAULT_WIDTH = 240;
const MIN_WIDTH = 200;
const MAX_WIDTH = 360;

function clampWidth(width: number, max = MAX_WIDTH): number {
  return Math.max(MIN_WIDTH, Math.min(max, Math.round(width)));
}

type RailLayout = {
  width: number;
  resize: (width: number, commit: boolean) => void;
  setResizing: (resizing: boolean) => void;
};
const RailContext = createContext<RailLayout | null>(null);

export function SectionShell({ storageScope, style, children, ...props }: ComponentProps<"section"> & { storageScope: SectionRail }) {
  const mounted = useClientMounted();
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [resizing, setResizing] = useState(false);
  useKeyChange(mounted, (ready) => {
    if (ready) setWidth(clampWidth(readSectionRailWidth(storageScope) ?? DEFAULT_WIDTH));
  }, { from: false });
  const resize = useCallback((next: number, commit: boolean) => {
    const value = clampWidth(next);
    setWidth(value);
    if (commit) writeSectionRailWidth(storageScope, value);
  }, [storageScope]);

  return (
    <section {...props} data-section-resizing={resizing || undefined}
      style={{ ...style, "--section-rail-width": `${width}px` } as CSSProperties}>
      <RailContext value={{ width, resize, setResizing }}>{children}</RailContext>
    </section>
  );
}

export function SectionRailPanel({ children }: Pick<ComponentProps<"div">, "children">) {
  const { t } = useTranslation();
  const layout = useContext(RailContext);
  const panel = useRef<HTMLDivElement>(null);
  const [renderedWidth, setRenderedWidth] = useState<number | null>(null);
  useEffect(() => {
    const element = panel.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setRenderedWidth(Math.round(element.getBoundingClientRect().width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const measureWidth = useCallback(() => panel.current?.getBoundingClientRect().width ?? DEFAULT_WIDTH, []);
  const ceiling = useCallback(() => {
    const available = panel.current?.parentElement?.clientWidth ?? MAX_WIDTH + 320;
    return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, available - 320));
  }, []);
  return (
    <div className="sec-rail" ref={panel}>
      {children}
      {layout ? <ResizeHandle className="section-rail-resize" label={t("nav.resize_label")}
        width={renderedWidth ?? layout.width} min={MIN_WIDTH} max={MAX_WIDTH} defaultWidth={DEFAULT_WIDTH}
        clamp={clampWidth} ceiling={ceiling} measureWidth={measureWidth} onResize={layout.resize} onResizeActive={layout.setResizing} /> : null}
    </div>
  );
}

"use client";

import "@/styles/features/section-rail.css";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { useClientMounted } from "@/hooks/useClientMounted";
import { useKeyChange } from "@/hooks/useKeyChange";
import { readSectionRailWidth, writeSectionRailWidth, type SectionRail } from "@/lib/appStorage";
import { viewportCeiling } from "@/lib/threadSpace";
import { viewportWidth } from "@/lib/shellMetrics";
import { ResizeHandle } from "./ui/ResizeHandle";

export const SECTION_RAIL_WIDTH_DEFAULT = 280;
export const SECTION_RAIL_WIDTH_MIN = 240;
export const SECTION_RAIL_WIDTH_MAX = 360;
export const SECTION_RAIL_VIEWPORT_SHARE = 0.22;

function clampWidth(width: number, max = SECTION_RAIL_WIDTH_MAX): number {
  const ceiling = Math.min(SECTION_RAIL_WIDTH_MAX, Math.max(SECTION_RAIL_WIDTH_MIN, max));
  return Math.max(SECTION_RAIL_WIDTH_MIN, Math.min(ceiling, Math.round(width)));
}

type RailLayout = {
  width: number;
  resize: (width: number, commit: boolean) => void;
  setResizing: (resizing: boolean) => void;
};
const RailContext = createContext<RailLayout | null>(null);

export function SectionShell({ storageScope, style, children, ...props }: ComponentProps<"section"> & { storageScope: SectionRail }) {
  const mounted = useClientMounted();
  const [width, setWidth] = useState(SECTION_RAIL_WIDTH_DEFAULT);
  const [resizing, setResizing] = useState(false);
  useKeyChange(mounted, (ready) => {
    if (ready) setWidth(clampWidth(readSectionRailWidth(storageScope) ?? SECTION_RAIL_WIDTH_DEFAULT));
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
  const measureWidth = useCallback(() => panel.current?.getBoundingClientRect().width ?? SECTION_RAIL_WIDTH_DEFAULT, []);
  const ceiling = useCallback(() => {
    const available = panel.current?.parentElement?.clientWidth ?? SECTION_RAIL_WIDTH_MAX + 360;
    const vwCap = viewportCeiling(SECTION_RAIL_WIDTH_MAX, SECTION_RAIL_VIEWPORT_SHARE, viewportWidth());
    return Math.max(SECTION_RAIL_WIDTH_MIN, Math.min(vwCap, available - 360));
  }, []);
  return (
    <div className="sec-rail" ref={panel}>
      {children}
      {layout ? <ResizeHandle className="section-rail-resize" label={t("nav.resize_label")}
        width={renderedWidth ?? layout.width} min={SECTION_RAIL_WIDTH_MIN} max={SECTION_RAIL_WIDTH_MAX} defaultWidth={SECTION_RAIL_WIDTH_DEFAULT}
        clamp={clampWidth} ceiling={ceiling} measureWidth={measureWidth} onResize={layout.resize} onResizeActive={layout.setResizing} /> : null}
    </div>
  );
}

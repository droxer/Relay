"use client";

import "../../styles/features/file-reader.css";
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { WrapContext } from "./ReaderCode";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogPortal } from "@/components/ui/dialog";
import { ICON, PageNext, PagePrevious, ReaderExpand, ReaderRestore, ReaderWrap } from "../icons";

const Expansion = createContext({ expanded: false, toggle: () => {} });

export function ReaderSizeButton() {
  const { t } = useTranslation();
  const { expanded, toggle } = useContext(Expansion);
  const Icon = expanded ? ReaderRestore : ReaderExpand;
  const label = t(expanded ? "artifact.exit_reader" : "artifact.expand_reader");
  return (
    <Button type="button" variant="ghost" size="icon-dense" className="reader-size"
      aria-label={label} tooltip={label} onClick={toggle}>
      <Icon size={ICON.sm} aria-hidden="true" />
    </Button>
  );
}

export function WrapButton() {
  const { t } = useTranslation();
  const { wrap, toggle } = useContext(WrapContext);
  return (
    <Button variant="ghost" type="button" size="icon-dense" className="reader-wrap"
      aria-pressed={wrap} aria-label={t("artifact.wrap_lines")} tooltip={t("artifact.wrap_lines")} onClick={toggle}>
      <ReaderWrap size={ICON.sm} aria-hidden="true" />
    </Button>
  );
}

export type ReadingPositions = Map<string, number>;

export function FileReaderPane({
  title, className, header, positionKey, positions, ids, current, select, details, children,
}: {
  title: string;
  header: ReactNode;
  className: string;
  positionKey: string;
  positions: ReadingPositions;
  ids: string[];
  current: string;
  select: (id: string) => void;
  details?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [wrap, setWrap] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const index = ids.indexOf(current);
  const content = (
    <div ref={surface} tabIndex={-1} className={`file-reader ${className}`}>
      {header}
      <ReadingSurface key={positionKey} positions={positions} positionKey={positionKey}>
        {children}
      </ReadingSurface>
      <div className="reader-footer" aria-live="polite">
        <span className="reader-details">{details}</span>
        {index >= 0 && ids.length > 1 ? (
          <>
            <Button type="button" variant="ghost" size="icon-dense" disabled={index === 0}
              aria-label={t("artifact.previous_file")} tooltip={t("artifact.previous_file")}
              onClick={() => select(ids[index - 1])}>
              <PagePrevious size={ICON.sm} aria-hidden="true" />
            </Button>
            <span className="tnum">{index + 1} / {ids.length}</span>
            <Button type="button" variant="ghost" size="icon-dense" disabled={index === ids.length - 1}
              aria-label={t("artifact.next_file")} tooltip={t("artifact.next_file")}
              onClick={() => select(ids[index + 1])}>
              <PageNext size={ICON.sm} aria-hidden="true" />
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );

  return (
    <Expansion.Provider value={{ expanded, toggle: () => setExpanded(!expanded) }}>
      <WrapContext.Provider value={{ wrap, toggle: () => setWrap(!wrap) }}>
        {!expanded && content}
        <Dialog open={expanded} onOpenChange={setExpanded}>
          {expanded && (
            <DialogPortal>
              <DialogContent className="reader-fullscreen" aria-label={title}
                initialFocus={surface}
                onKeyDownCapture={event => {
                  if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setExpanded(false);
                }}
                finalFocus={() => surface.current?.querySelector<HTMLButtonElement>(".reader-size") ?? null}>
                {content}
              </DialogContent>
            </DialogPortal>
          )}
        </Dialog>
      </WrapContext.Provider>
    </Expansion.Provider>
  );
}

// Wait for lazy Markdown and syntax rendering before restoring a long document.
// The positions belong to the open panel, never to a global or persistent store.
function ReadingSurface({ positions, positionKey, children }: {
  positions: ReadingPositions;
  positionKey: string;
  children: ReactNode;
}) {
  const restore = useCallback((root: HTMLDivElement | null) => {
    const top = positions.get(positionKey);
    if (!root || !top) return;
    const observer = new ResizeObserver(() => {
      const scroller = root.querySelector(".artifact-preview-body, .workspace-preview-viewport .artifact-viewer-body");
      if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return;
      scroller.scrollTop = top;
      changes.disconnect();
      observer.disconnect();
    });

    const watch = () => root.querySelectorAll(".artifact-viewer-body, .doc-prose, .code-view").forEach(el => observer.observe(el));
    watch();
    const changes = new MutationObserver(watch);
    changes.observe(root, { childList: true, subtree: true });
    return () => { changes.disconnect(); observer.disconnect(); };
  }, [positions, positionKey]);
  return (
    <div className="reader-surface" ref={restore} onScrollCapture={event => {
      const target = event.target;
      if (target instanceof HTMLElement && target.matches(".artifact-preview-body, .workspace-preview-viewport .artifact-viewer-body")) {
        positions.set(positionKey, target.scrollTop);
      }
    }}>
      {children}
    </div>
  );
}

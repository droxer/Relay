"use client";

import { useCallback, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { OverlayCloseButton } from "@/components/ui/OverlayCloseButton";
import { ResizeHandle } from "@/components/ui/ResizeHandle";
import { readDrawerWidth, writeDrawerWidth } from "@/lib/appStorage";
import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogPortal,
  DialogTitle,
  DialogViewport,
} from "@/components/ui/dialog";
import { useOnOpen } from "@/hooks/useKeyChange";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useSheetDrag } from "@/hooks/useSheetDrag";
import { OVERLAY_TAKEOVER_QUERY } from "@/lib/breakpoints";

/** Named panel widths — call sites pick a role, not a pixel count, so drawer
 *  sizing stays consistent across the app. `form` for single-column edit
 *  forms, `detail` for read/inspect panels, `wide` for preview panes. `task`
 *  and `routine` are the task-board drawer's two variants (routine needs room
 *  for its schedule fields). These are only the defaults: every named-width
 *  drawer can be dragged wider and remembers the chosen width per role. */
const DRAWER_WIDTHS = {
  form: 520,
  detail: 600,
  task: 800,
  routine: 820,
  wide: 1080,
} as const;

/** The resize gesture's floor, and a cap so a drag cannot bury the page
 *  under the panel. The live ceiling (viewport) is measured at gesture
 *  start, like the shell splitters. */
const DRAWER_WIDTH_MIN = 380;
const DRAWER_WIDTH_MAX = 1600;

type DrawerWidth = keyof typeof DRAWER_WIDTHS;

interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** "record" sets a title a user or an agent authored (a task or skill
   *  name) in the calmer content role, as `PageHeader titleVariant="record"`
   *  does; the default is the fixed-noun tier. */
  titleVariant?: "default" | "record";
  subtitle?: ReactNode;
  /** Render the subtitle in the mono face — for ID/handle subtitles. */
  subtitleMono?: boolean;
  kicker?: ReactNode;
  /** Named width role, or an explicit pixel width for one-off layouts. */
  width?: DrawerWidth | number;
  children: ReactNode;
  /** Pinned action bar rendered as a flex sibling below the scroll body. */
  footer?: ReactNode;
  /** Status kept above the pinned actions, visible from any scroll position. */
  footerNotice?: ReactNode;
  /** Restore focus to a trigger or fallback when the original control may unmount. */
  finalFocus?: ComponentProps<typeof DialogContent>["finalFocus"];
  closeLabel?: string;
  /** Accessible name override. Defaults to `title` when it is a string. */
  ariaLabel?: string;
  /** Extra class on the scroll body — e.g. to opt into a flex-column layout
   *  so a form footer can anchor to the bottom of the panel. */
  bodyClassName?: string;
  /** Stacking order — higher = on top. Used when multiple drawers open at once. */
  layer?: number;
  /** Called once the exit animation completes and the panel has left the DOM.
   *  Lets parents defer unmounting form state until the close has fully played. */
  onClosed?: () => void;
}

/**
 * The app's side panel, on the shared Dialog primitive.
 *
 * Everything this component used to do by hand — Escape, the Tab trap,
 * autofocus, focus restore, the body scroll lock, holding the panel in the
 * DOM for its exit animation, and tracking which of several open drawers owns
 * the keyboard — now comes from base-ui. What is left here is the drawer's
 * own shape: a named width, a header with kicker/title/subtitle, and a
 * scrolling body.
 *
 * Stacking still takes a `layer`, because the z-index has to beat the sibling
 * backdrops, but the UNDERLAY treatment is no longer computed: base-ui marks
 * a popup with `data-nested-dialog-open` when a drawer opens above it, and
 * admin-v2-drawers.css recesses it from there.
 */
function coarsePointer(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
}

export function Drawer({
  open,
  onClose,
  title,
  titleVariant = "default",
  subtitle,
  subtitleMono = false,
  kicker,
  width = "detail",
  children,
  footer,
  footerNotice,
  finalFocus,
  closeLabel,
  ariaLabel,
  bodyClassName,
  layer = 0,
  onClosed,
}: DrawerProps) {
  const { t } = useTranslation();
  const resolvedCloseLabel = closeLabel ?? t("drawer.close");
  const titleId = useId();
  const subtitleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  /* Width is a role default until the user drags the edge; the dragged width
     persists per role so e.g. every task record opens at the width the user
     last chose. Read on open, not in the initializer — the portal content is
     what mounts, and storage reads during prerender would mismatch. */
  const widthRole = typeof width === "number" ? null : width;
  const [draggedWidth, setDraggedWidth] = useState<number | null>(null);
  useOnOpen(open && widthRole !== null, () => {
    const stored = widthRole === null ? null : readDrawerWidth(widthRole);
    setDraggedWidth(stored === null ? null : Math.min(Math.max(stored, DRAWER_WIDTH_MIN), DRAWER_WIDTH_MAX));
  }, widthRole ?? "");
  const onResize = useCallback((next: number, commit: boolean) => {
    setDraggedWidth(next);
    if (commit && widthRole !== null) writeDrawerWidth(widthRole, next);
  }, [widthRole]);

  const resolvedWidth =
    draggedWidth ?? (typeof width === "number" ? width : DRAWER_WIDTHS[width]);
  const resolvedAriaLabel = ariaLabel ?? (typeof title === "string" ? title : undefined);

  /* On a touch phone the drawer is a full-screen sheet, and a sheet is
     dismissed the native way too: drag its header down. */
  const touchSheet = useMediaQuery(`${OVERLAY_TAKEOVER_QUERY} and (pointer: coarse)`);
  const { offset: dragY, handlers: dragHandlers, reset: resetDrag } = useSheetDrag(onClose, touchSheet);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        resetDrag();
        onClosed?.();
      }}
    >
      <DialogPortal>
        <DialogBackdrop
          className="adm-drawer-backdrop"
          style={{ zIndex: `calc(var(--z-drawer) + ${layer + 1})` }}
        />
        <DialogViewport
          className="adm-drawer-viewport"
          style={{ zIndex: `calc(var(--z-drawer) + ${layer + 1})` }}
        >
          <DialogContent
            ref={panelRef}
            render={<aside />}
            className="adm-drawer"
            aria-label={resolvedAriaLabel}
            aria-labelledby={resolvedAriaLabel ? undefined : titleId}
            aria-describedby={subtitle ? subtitleId : undefined}
            data-dragging={dragY > 0 || undefined}
            style={{
              "--adm-drawer-w": `${resolvedWidth}px`,
              ...(dragY > 0 ? { transform: `translateY(${dragY}px)`, "--sheet-drag": `${dragY}px` } : {}),
            } as React.CSSProperties}
            /* `[data-modal-initial-focus]` stays the call-site convention —
               eight drawers mark their first meaningful field with it. What
               changed is who reads it: the primitive, through this prop,
               instead of a hand-rolled trap.
               A coarse pointer keeps focus on the panel itself, because
               focusing a field there throws up the on-screen keyboard over
               the drawer the moment it opens — and `true` (the first
               tabbable) landed on the close button, so every phone drawer
               opened wearing a focus ring and a "Close drawer" tooltip over
               its own tabs. A drawer opened by a route rather than a tap
               (a deep link) reports no touch, so the pointer decides.
               With no marked field, a fine pointer takes the panel too: the
               close button would show that same tooltip over the record's
               Edit and menu buttons, and take the first click. Tab from the
               panel still reaches the close button first. */
            initialFocus={(openType) =>
              openType === "touch" || coarsePointer()
                ? panelRef.current ?? true
                : panelRef.current?.querySelector<HTMLElement>("[data-modal-initial-focus]") ?? panelRef.current ?? true
            }
            finalFocus={finalFocus}
          >
            <header className="adm-drawer-head" {...dragHandlers}>
              <div className="adm-drawer-head-text flex flex-col gap-(--sp-1) min-w-0">
                {kicker ? <p className="adm-drawer-kicker">{kicker}</p> : null}
                <DialogTitle id={titleId} className={titleVariant === "record" ? "adm-drawer-title adm-drawer-title--record" : "adm-drawer-title"} render={<h2 />}>
                  {title}
                </DialogTitle>
                {subtitle ? (
                  <DialogDescription
                    id={subtitleId}
                    className={`adm-drawer-sub${subtitleMono ? " adm-drawer-sub--mono" : ""}`}
                    translate={subtitleMono ? "no" : undefined}
                    render={<p />}
                  >
                    {subtitle}
                  </DialogDescription>
                ) : null}
              </div>
              <OverlayCloseButton
                label={resolvedCloseLabel}
                onClick={onClose}
                className="overlay-close"
              />
            </header>
            <div className={`adm-drawer-body${bodyClassName ? ` ${bodyClassName}` : ""}`}>{children}</div>
            {footerNotice ? <div className="adm-drawer-footer-notice">{footerNotice}</div> : null}
            {footer ? <footer className="adm-drawer-footer">{footer}</footer> : null}
            {/* The left edge doubles as a splitter: the drawer sits at the
                viewport's inline-end, so it grows inline-start. Numeric
                widths are one-off layouts and stay fixed. Hidden by CSS at
                the mobile breakpoint, where the drawer takes full width.
                The ceiling mirrors the 92vw cap in .adm-drawer
                (admin-v2-drawers.css) — a wider value than the CSS cap
                would drag dead.
                Last in DOM order on purpose: it is absolutely positioned, so
                order is invisible, but it decides tab order. Placed first, it
                was the panel's first tabbable — every drawer without a marked
                field opened with focus (and a focus ring) on the splitter. */}
            {widthRole !== null ? (
              <ResizeHandle
                className="adm-drawer-resize"
                label={t("drawer.resize_label")}
                width={resolvedWidth}
                min={DRAWER_WIDTH_MIN}
                max={DRAWER_WIDTH_MAX}
                defaultWidth={DRAWER_WIDTHS[widthRole]}
                grows="inline-start"
                clamp={(next, limit) => Math.min(Math.max(next, DRAWER_WIDTH_MIN), Math.min(limit, DRAWER_WIDTH_MAX))}
                ceiling={() => Math.floor(window.innerWidth * 0.92)}
                onResize={onResize}
                onResizeActive={() => {}}
              />
            ) : null}
          </DialogContent>
        </DialogViewport>
      </DialogPortal>
    </Dialog>
  );
}

"use client";

import "../../styles/features/backlog-list.css";
import { useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { AdminDelete, ICON } from "../icons";
import type { SelectionCheckState } from "../../lib/taskSelection";

/**
 * The two pieces of the batch-action surface, shared by the backlog board and
 * the routines board: the per-record checkbox and the bar that acts on what is
 * checked. They live together because they are one interaction — a checkbox
 * with no bar is a dead control, and a bar with no count is a lie.
 */

export function TaskSelectCheckbox({
  checked,
  label,
  className,
  onCheckedChange,
}: {
  checked: boolean;
  label: string;
  className?: string;
  onCheckedChange: (shiftKey?: boolean) => void;
}) {
  const shiftRef = useRef(false);
  return (
    <Checkbox
      className={className}
      checked={checked}
      aria-label={label}
      // The row/card behind this control opens the edit drawer on click; the
      // checkbox must pick the record, not also open it. Capture Shift so the
      // owning list can select a contiguous range.
      onClick={(event) => {
        event.stopPropagation();
        shiftRef.current = event.shiftKey;
      }}
      onCheckedChange={() => {
        const shift = shiftRef.current;
        shiftRef.current = false;
        onCheckedChange(shift);
      }}
    />
  );
}

export function TaskSelectAllCheckbox({
  state,
  label,
  onToggle,
}: {
  state: SelectionCheckState;
  label: string;
  onToggle: () => void;
}) {
  return (
    <Checkbox
      className="backlog-select-box"
      checked={state === "all"}
      indeterminate={state === "some"}
      aria-label={label}
      onCheckedChange={() => onToggle()}
    />
  );
}

/**
 * Anchored to the bottom of the board rather than replacing the page header:
 * the header keeps its create/refresh actions available, and the bar can name
 * the count without the record list jumping when a selection starts.
 */
export function TaskSelectionBar({
  count,
  deleting,
  onDelete,
  onClear,
  deleteLabel,
  selectedLabel,
  actions,
  recovery,
  moving,
}: {
  count: number;
  deleting: boolean;
  onDelete: () => void;
  onClear: () => void;
  deleteLabel: string;
  selectedLabel?: string;
  /** Surface-specific batch actions (status, priority, assign, move…), set before Clear. */
  actions?: ReactNode;
  recovery?: ReactNode;
  /** True when a non-delete batch operation is running, so the Delete button stays idle-labelled. */
  moving?: boolean;
}) {
  const { t } = useTranslation();
  if (count === 0) return null;

  return (
    <div className="task-selection-bar" role="region" aria-label={t("backlog.selection")}>
      <p className="task-selection-count" aria-live="polite">{selectedLabel ?? t("backlog.selected", { count })}</p>
      <div className="task-selection-actions inline-cluster flex-wrap">
        {recovery}
        {actions}
        {actions ? <span className="task-selection-divider" aria-hidden="true" /> : null}
        <Button variant="ghost" type="button" onClick={onClear} disabled={deleting}>
          {t("backlog.clear_selection")}
        </Button>
        <Button variant="destructive" type="button" onClick={onDelete} disabled={deleting}>
          <AdminDelete size={ICON.sm} />
          {deleting && !moving ? t("backlog.deleting") : deleteLabel}
        </Button>
      </div>
    </div>
  );
}

"use client";

import { Button } from "@/components/ui/button";
import { RelayEmptyState } from "./RelayEmptyState";
import {
  ActionCompose,
  ICON,
} from "./icons";

// Task boards share the same first-use design as the feature directories.
export function BoardEmpty({
  feature = "tasks",
  title,
  body,
  createLabel,
  onCreate,
  clearLabel,
  onClear,
}: {
  feature?: "tasks" | "routines";
  title: string;
  body: string;
  createLabel?: string;
  onCreate?: () => void;
  clearLabel?: string;
  onClear?: () => void;
}) {
  return (
    <RelayEmptyState
      feature={feature}
      className="relay-empty--board"
      fill
      title={title}
      body={body}
      actions={onCreate && createLabel ? (
        // The board's one move earns the full 40px default tier — same as
        // every other empty-state primary; the clear action stays demoted.
        <Button onClick={onCreate}>
          <ActionCompose size={ICON.sm} />
          {createLabel}
        </Button>
      ) : onClear && clearLabel ? (
        <Button size="dense" variant="outline" onClick={onClear}>
          {clearLabel}
        </Button>
      ) : undefined}
    />
  );
}

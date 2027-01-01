import { cn } from "@/lib/utils";
import type { TaskStatus } from "../types";
import { ICON } from "./icons";

/**
 * The one glyph for a task's lifecycle status, drawn the same on every surface
 * that shows one: the issue table, a row's status control and its menu, the
 * board's lane heads, group bands, and the record.
 *
 * Native 16×16 geometry (ICON.md) with 1.1px stroke harmonizes optically with
 * adjacent 16px Lucide glyphs (1.0px rendered stroke), and the done state uses
 * a matching outlined ring and checkmark so completed rows stay quiet.
 */
const PROGRESS: Partial<Record<TaskStatus, number>> = {
  running: 0.5,
  review: 0.75,
};

/* r=2.25 with a 4.5-wide stroke paints a disc of radius 4.5 with a light
   breathing gap inside the 6.25-radius ring. */
const PIE_RADIUS = 2.25;
const PIE_CIRCUMFERENCE = 2 * Math.PI * PIE_RADIUS;

export function TaskStatusIcon({ status, className }: { status: TaskStatus; className?: string }) {
  const progress = PROGRESS[status];
  return (
    <svg
      viewBox="0 0 16 16"
      width={ICON.md}
      height={ICON.md}
      aria-hidden="true"
      focusable="false"
      className={cn("task-status-icon", className)}
      data-status={status}
    >
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.1"
        strokeDasharray={status === "backlog" ? "2.1 2.1" : undefined} />
      {status === "done" ? (
        <path d="M5.25 8.15 7.1 10l3.7-3.95" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
      ) : null}
      {progress ? (
        // Grouped so the breathing scale does not replace the circle's rotate.
        <g className="task-status-fill">
          <circle cx="8" cy="8" r={PIE_RADIUS} fill="none" stroke="currentColor" strokeOpacity="0.72" strokeWidth={PIE_RADIUS * 2}
            strokeDasharray={`${progress * PIE_CIRCUMFERENCE} ${PIE_CIRCUMFERENCE}`} transform="rotate(-90 8 8)" />
        </g>
      ) : null}
      {status === "queued" ? (
        <path d="M8 4.6V8l2.4 1.5" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
      ) : null}
      {status === "waiting_for_human" ? (
        <circle className="task-status-wait" cx="8" cy="8" r="1.75" fill="currentColor" />
      ) : null}
      {status === "blocked" ? (
        <path d="M4.6 8h6.8" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
      ) : null}
      {status === "cancelled" ? (
        <path d="M4.5 11.5 11.5 4.5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
      ) : null}
    </svg>
  );
}

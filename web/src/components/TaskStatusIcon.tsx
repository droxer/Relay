import { cn } from "@/lib/utils";
import type { TaskStatus } from "../types";
import { ICON } from "./icons";

/**
 * The one glyph for a task's lifecycle status, drawn the same on every surface
 * that shows one: the issue table, a row's status control and its menu, the
 * board's lane heads, group bands, and the record.
 *
 * Native 16×16 geometry (ICON.md) with 1.35px stroke harmonizes optically with
 * adjacent 16px Lucide glyphs (1.25px rendered stroke), and the done checkmark
 * uses a deterministic evenodd cutout so it stays crisp over any surface plane.
 */
const PROGRESS: Partial<Record<TaskStatus, number>> = {
  running: 0.5,
  review: 0.75,
};

/* r=2.7 with a 5.4-wide stroke paints a disc of radius 5.4 whose dash length
   is the filled fraction — a pie without computing an arc path. */
const PIE_RADIUS = 2.7;
const PIE_CIRCUMFERENCE = 2 * Math.PI * PIE_RADIUS;

/* Filled 6.5-radius disc at (8,8) with a knocked-out checkmark (evenodd). */
const DONE_CUTOUT_PATH =
  "M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm3.35 4.7a.75.75 0 0 1 .02 1.06l-3.7 3.85a.75.75 0 0 1-1.07.01L4.65 9.17a.75.75 0 1 1 1.06-1.06l1.4 1.4 3.18-3.3a.75.75 0 0 1 1.06-.01Z";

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
      {status === "done" ? (
        <path d={DONE_CUTOUT_PATH} fill="currentColor" fillRule="evenodd" clipRule="evenodd" />
      ) : (
        <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.35"
          strokeDasharray={status === "backlog" ? "2.1 2.1" : undefined} />
      )}
      {progress ? (
        // Grouped so the breathing scale does not replace the circle's rotate.
        <g className="task-status-fill">
          <circle cx="8" cy="8" r={PIE_RADIUS} fill="none" stroke="currentColor" strokeWidth={PIE_RADIUS * 2}
            strokeDasharray={`${progress * PIE_CIRCUMFERENCE} ${PIE_CIRCUMFERENCE}`} transform="rotate(-90 8 8)" />
        </g>
      ) : null}
      {status === "queued" ? (
        <path d="M8 4.4V8l2.6 1.6" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      ) : null}
      {status === "waiting_for_human" ? (
        <circle className="task-status-wait" cx="8" cy="8" r="2.25" fill="currentColor" />
      ) : null}
      {status === "blocked" ? (
        <path d="M4.4 8h7.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      ) : null}
      {status === "cancelled" ? (
        <path d="M4.2 11.8 11.8 4.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      ) : null}
    </svg>
  );
}

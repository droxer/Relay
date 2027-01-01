import type { CollaborationStyle } from "../../types";
import { ActionRoute, ICON, MarkLead, WorkflowPipeline } from "../icons";

/** A predefined Workflow's glyph. Shape and words carry meaning; color is
 *  only a secondary cue. */
export function PredefinedWorkflowIcon({ style, size = ICON.md, className }: {
  style: CollaborationStyle;
  size?: number;
  className?: string;
}) {
  const Icon = style === "pipeline" ? WorkflowPipeline : style === "lead_led" ? MarkLead : ActionRoute;
  return <Icon size={size} aria-hidden="true" className={className} />;
}

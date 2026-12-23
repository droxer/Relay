"use client";

import "../../styles/features/workflow.css";
import "../../styles/features/collab-style.css";

import { useTranslation } from "react-i18next";
import type { AgentTeam, CollaborationStyle } from "../../types";
import { approvalSlotIndex, previewGaps, previewSlots, type SlotMember } from "../../lib/collaborationStyle";
import { predefinedStyle, teamWorkflowPreviews } from "../../lib/workflowSelection";
import { ActionRetry, DisclosureChevron } from "../icons";
import { PredefinedWorkflowIcon } from "./PredefinedWorkflowIcon";
import { WorkflowAgentFace } from "./WorkflowAgentFace";
import { WorkflowGraph } from "./WorkflowGraph";
import { useWorkflowName } from "./WorkflowSelect";

/** One statement of a Team's Workflow, read or edited: its name and kind,
 *  what it means, then who does what — role slots for a predefined Workflow,
 *  numbered steps for a custom one. Both answer the same question, so they
 *  share one frame. */
export function TeamWorkflowPreview({ team, workflowId, members, leadId, approval, nameOf, imageOf }: {
  team: AgentTeam;
  workflowId: string;
  members: SlotMember[];
  leadId?: string;
  approval?: boolean;
  nameOf: (agentId: string) => string;
  imageOf?: (agentId: string) => string | null | undefined;
}) {
  const { t } = useTranslation();
  const workflowName = useWorkflowName(team);
  const style = predefinedStyle(workflowId);
  const custom = style ? undefined : teamWorkflowPreviews(team).find(item => item.id === workflowId);
  return <div className="workflow-preview" data-kind={style ? "predefined" : "steps"} data-style={style}>
    <div className="workflow-preview-head flex flex-wrap items-center gap-y-(--sp-1) gap-x-(--sp-2) min-w-0">
      <span className="workflow-preview-name">
        {style ? <PredefinedWorkflowIcon style={style} /> : null}
        {workflowName(workflowId)}
      </span>
      <span className="workflow-preview-kind">{t(style ? "workflow.predefined" : "workflow.custom")}</span>
    </div>
    {style ? <>
      <p className="workflow-preview-hint">{t(`collab_style.${style}_hint`)}</p>
      <RoleSlots members={members} leadId={leadId} style={style} approval={approval} nameOf={nameOf} imageOf={imageOf} />
    </> : custom ? (
      <WorkflowGraph
        mode="definition"
        title={custom.name}
        steps={custom.workflowSteps}
        agentName={nameOf}
        agentImage={imageOf}
        compact
        hideHeader
      />
    )
      : null}
  </div>;
}

const initialOf = (name: string) => Array.from(name.trim())[0]?.toUpperCase() ?? "?";

/** Who fills each role slot of a predefined Workflow, in run order. */
function RoleSlots({ members, leadId, style, nameOf, imageOf, approval }: {
  members: SlotMember[]; leadId?: string; style: CollaborationStyle; nameOf: (id: string) => string;
  imageOf?: (id: string) => string | null | undefined;
  /** The team's person approves the work before the final step. */
  approval?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const preview = previewSlots(members, leadId, style);
  const approvalAt = approvalSlotIndex(preview, approval);
  const gaps = previewGaps(members, preview);
  const skippedNames = new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(gaps.skipped.map(nameOf));
  // Lead-led closes on the lead again; name that step for what it does.
  // A pipeline step is "a member"; its role is what tells the steps apart.
  const roleOf = (id: string) => members.find((member) => member.id === id)?.role;
  const slotLabel = (slot: string, memberId: string, index: number) => {
    const role = roleOf(memberId);
    if (slot === "member" && role) return t(`team_work.role_${role}`, { defaultValue: t("collab_style.slot_member") });
    return t(`collab_style.slot_${slot === "lead" && index > 0 ? "lead_summary" : slot}`);
  };
  const approvalStep = { key: "approval", slot: "approval", memberId: undefined as string | undefined, role: t("collab_style.slot_approval"), name: t("collab_style.slot_approval_name") };
  const steps = preview.slots.flatMap((slot, index) => [
    ...(index === approvalAt ? [approvalStep] : []),
    { key: `${slot.slot}-${index}`, slot: slot.slot, memberId: slot.memberId as string | undefined, role: slotLabel(slot.slot, slot.memberId, index), name: nameOf(slot.memberId) },
  ]);
  const builder = preview.slots.find((slot) => slot.slot === "builder");
  const reviewer = preview.slots.find((slot) => slot.slot === "reviewer");
  return <div className="collab-style-preview grid gap-(--sp-2) min-w-0" data-style={preview.style} aria-live="polite">
    {/* Each step carries the arrow to the next, so a wrapped line ends on
        "→" and continues, never starting with a stranded arrow. */}
    <ol className="collab-style-sequence">
      {steps.map((step, index) => <li key={step.key} data-slot={step.slot}>
        <span className="collab-style-step">
          {step.memberId
            ? <WorkflowAgentFace imageUrl={imageOf?.(step.memberId)} />
            : <span className="collab-style-step-avatar" aria-hidden="true">{initialOf(step.name)}</span>}
          <span className="collab-style-step-text">
            <span className="collab-style-step-role micro-label">{step.role}<span className="sr-only">: </span></span>
            <span className="collab-style-step-name primary-label wrap-anywhere">{step.name}</span>
          </span>
        </span>
        {index < steps.length - 1 ? <DisclosureChevron aria-hidden="true" className="collab-style-arrow" /> : null}
      </li>)}
    </ol>
    {builder && reviewer ? <p className="collab-style-loop">
      <ActionRetry aria-hidden="true" className="size-4 shrink-0" />
      <span>{t("collab_style.loop_until_approved", { builder: nameOf(builder.memberId), reviewer: nameOf(reviewer.memberId) })}</span>
    </p> : null}
    {approvalAt !== null ? <p className="collab-style-loop">
      {t("collab_style.approval_loop", { next: nameOf(preview.slots[approvalAt].memberId) })}
    </p> : null}
    {gaps.specialistBuilder ? <p className="collab-style-loop">{t("collab_style.specialist_builds", { name: nameOf(gaps.specialistBuilder) })}</p> : null}
    {gaps.skipped.length ? <p className="collab-style-loop">{t("collab_style.members_skipped", { count: gaps.skipped.length, names: skippedNames })}</p>
      : preview.fallbackFrom ? <p className="collab-style-loop">{t("collab_style.fallback_solo")}</p> : null}
  </div>;
}

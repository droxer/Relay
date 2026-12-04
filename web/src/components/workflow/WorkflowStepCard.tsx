"use client";

import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { WorkflowAgent } from "./WorkflowEditor";
import type { WorkflowFieldError, WorkflowStepDraft, WorkflowStepField } from "../../lib/workflowTeamDraft";
import { WORKFLOW_LIMITS } from "../../lib/workflowTeamDraft";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { WorkflowAgentFace } from "./WorkflowAgentFace";
import { RosterAgentItem, RosterTriggerValue } from "../roster/RosterOption";
import { AdminDelete, ChevronDownIcon, ChevronUpIcon, ICON, NavMore } from "../icons";

type Props = {
  step: WorkflowStepDraft;
  index: number;
  count: number;
  agents: readonly WorkflowAgent[];
  errors?: Partial<Record<WorkflowStepField, WorkflowFieldError>>;
  disabled?: boolean;
  parallelGroup?: number;
  executionMode?: WorkflowStepDraft["executionMode"];
  outputsRequired?: boolean;
  showOutputs?: boolean;
  onExecutionModeChange?: (mode: WorkflowStepDraft["executionMode"]) => void;
  expanded: boolean;
  onToggle: () => void;
  onChange: (patch: Partial<WorkflowStepDraft>) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
};

/** One ordered step: its name, the Project Agent who owns it, what it must
 *  record, and whether a person approves it first. Reordering is by buttons
 *  (and the phone's action sheet), never drag, so touch and keyboard both work. */
export function WorkflowStepCard({
  step, index, count, agents, errors = {}, disabled, parallelGroup, executionMode,
  outputsRequired, showOutputs, onExecutionModeChange, expanded, onToggle, onChange, onMove, onRemove,
}: Props) {
  const { t } = useTranslation();
  const uid = useId();
  const id = (field: string) => `${uid}-${field}`;
  const errorText = (field: WorkflowStepField) => {
    const code = errors[field];
    if (!code) return undefined;
    const limit = field === "instructions" ? WORKFLOW_LIMITS.instructions
      : field === "name" ? WORKFLOW_LIMITS.name : WORKFLOW_LIMITS.line;
    return t(`workflow.error_${code}`, { limit, max: WORKFLOW_LIMITS.lines });
  };
  const described = (field: WorkflowStepField, slug: string, hintId?: string) => ({
    "aria-invalid": Boolean(errors[field]) || undefined,
    "aria-describedby": [hintId, errors[field] ? id(`${slug}-error`) : undefined].filter(Boolean).join(" ") || undefined,
  });
  const stepLabel = t("workflow.step_label", { index: index + 1 });
  const owner = agents.find((agent) => agent.id === step.agentId);
  const needsAttention = Object.keys(errors).length > 0;
  const first = index === 0;
  const last = index === count - 1;

  return (
    <li className="workflow-step-card" aria-labelledby={id("title")}>
      <div className="workflow-step-head">
        <button type="button" className="workflow-step-toggle" onClick={onToggle}
          aria-expanded={expanded} aria-controls={id("detail")} aria-labelledby={`${id("order")} ${id("title")}`}
          aria-describedby={id("summary")}>
          <span id={id("order")} className="sr-only">{stepLabel}</span>
          <span className="workflow-step-index tnum" aria-hidden="true">{index + 1}</span>
          <span className="workflow-step-title">
            <span id={id("title")} className="workflow-step-title-text">{step.name.trim() || t("workflow.untitled_step")}</span>
            <span id={id("summary")} className="workflow-step-summary">
              {!expanded && owner ? <span className="workflow-step-owner">
                <WorkflowAgentFace imageUrl={owner.profileImageUrl} />
                <span translate="no">{owner.displayName}</span>
              </span> : null}
              {parallelGroup || executionMode === "review" ? <span className="workflow-parallel-role">
                {parallelGroup ? t("workflow.parallel_group", { number: parallelGroup }) : t("workflow.execution_review")}
              </span> : null}
              {step.requiresApproval ? <span className="workflow-step-gate">{t("workflow.gate_badge")}</span> : null}
              {!expanded && needsAttention ? <span className="text-destructive">{t("workflow.step_needs_attention")}</span> : null}
            </span>
          </span>
          <ChevronDownIcon size={ICON.sm} className="workflow-step-chevron" aria-hidden="true" />
        </button>
        {count > 1 ? <div className="workflow-step-actions">
          <Button type="button" variant="ghost" size="icon-dense" className="workflow-step-move"
            aria-label={t("workflow.move_up", { step: stepLabel })} disabled={disabled || first} onClick={() => onMove(index - 1)}>
            <ChevronUpIcon size={ICON.sm} aria-hidden="true" />
          </Button>
          <Button type="button" variant="ghost" size="icon-dense" className="workflow-step-move"
            aria-label={t("workflow.move_down", { step: stepLabel })} disabled={disabled || last} onClick={() => onMove(index + 1)}>
            <ChevronDownIcon size={ICON.sm} aria-hidden="true" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={disabled}
              render={(
                <Button type="button" variant="ghost" size="icon-dense" className="workflow-step-menu" aria-label={t("workflow.step_actions", { step: stepLabel })}>
                  <NavMore size={ICON.sm} aria-hidden="true" />
                </Button>
              )}
            />
            <DropdownMenuContent align="end">
              <DropdownMenuItem className="workflow-step-mobile-move" disabled={first} onClick={() => onMove(index - 1)}>{t("workflow.move_up_short")}</DropdownMenuItem>
              <DropdownMenuItem className="workflow-step-mobile-move" disabled={last} onClick={() => onMove(index + 1)}>{t("workflow.move_down_short")}</DropdownMenuItem>
              <DropdownMenuItem disabled={first} onClick={() => onMove(0)}>{t("workflow.move_first")}</DropdownMenuItem>
              <DropdownMenuItem disabled={last} onClick={() => onMove(count - 1)}>{t("workflow.move_last")}</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem danger onClick={onRemove}>
                <AdminDelete size={ICON.sm} aria-hidden="true" />
                {t("workflow.step_remove")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div> : null}
      </div>

      <div id={id("detail")} className="workflow-step-detail" hidden={!expanded}>
        {expanded ? <>
          <div className="workflow-step-fields">
            <Field label={t("workflow.step_name")} wrapper="div" htmlFor={id("name")} required error={errorText("name")} errorId={id("name-error")}>
              <Input
                id={id("name")}
                value={step.name}
                maxLength={WORKFLOW_LIMITS.name}
                autoComplete="off"
                disabled={disabled}
                required
                data-workflow-step-name
                placeholder={t("workflow.step_name_placeholder")}
                onChange={(event) => onChange({ name: event.target.value })}
                {...described("name", "name")}
              />
            </Field>
            <Field label={t("workflow.step_agent")} labelId={id("agent-label")} wrapper="div" required error={errorText("agentId")} errorId={id("agent-error")}>
              <Select value={step.agentId} onValueChange={(value) => onChange({ agentId: String(value ?? "") })} disabled={disabled}>
                <SelectTrigger className="w-full" aria-labelledby={id("agent-label")} aria-required="true" {...described("agentId", "agent")}>
                  <SelectValue placeholder={t("workflow.step_agent_placeholder")}>
                    {(value: string | null) => {
                      const picked = agents.find((agent) => agent.id === value);
                      return picked ? <RosterTriggerValue agent={picked} /> : t(value ? "workflow.reassign_agent" : "workflow.step_agent_placeholder");
                    }}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup aria-label={t("workflow.step_agent")}>
                    {agents.map((agent) => <RosterAgentItem key={agent.id} value={agent.id} agent={agent} />)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field label={t("workflow.step_instructions")} wrapper="div" htmlFor={id("instructions")} required error={errorText("instructions")} errorId={id("instructions-error")} className="workflow-step-wide">
              <Textarea
                id={id("instructions")}
                rows={3}
                value={step.instructions}
                maxLength={WORKFLOW_LIMITS.instructions}
                disabled={disabled}
                required
                onChange={(event) => onChange({ instructions: event.target.value })}
                {...described("instructions", "instructions")}
              />
            </Field>
            <Field label={t("workflow.step_criteria")} wrapper="div" htmlFor={id("criteria")} required
              hint={<span id={id("criteria-hint")}>{t("team_work.one_per_line")}</span>}
              error={errorText("acceptanceCriteria")} errorId={id("criteria-error")} className="workflow-step-wide">
              <Textarea
                id={id("criteria")}
                rows={2}
                value={step.acceptanceCriteria}
                disabled={disabled}
                required
                onChange={(event) => onChange({ acceptanceCriteria: event.target.value })}
                {...described("acceptanceCriteria", "criteria", id("criteria-hint"))}
              />
            </Field>
            {onExecutionModeChange ? (
              <Field label={t("workflow.execution")} wrapper="div" htmlFor={id("execution")} className="workflow-step-wide">
                <Select value={executionMode ?? "sequential"} disabled={disabled}
                  onValueChange={value => onExecutionModeChange(value === "parallel" || value === "review" ? value : undefined)}>
                  <SelectTrigger id={id("execution")} className="w-full min-w-0">
                    <SelectValue>{t(`workflow.execution_${executionMode ?? "sequential"}`)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sequential">{t("workflow.execution_sequential")}</SelectItem>
                    <SelectItem value="parallel">{t("workflow.execution_parallel")}</SelectItem>
                    <SelectItem value="review">{t("workflow.execution_review")}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            ) : null}
            {showOutputs ? (
              <Field label={t(outputsRequired ? "workflow.parallel_outputs" : "workflow.step_outputs")}
                wrapper="div" htmlFor={id("outputs")} required={outputsRequired}
                hint={<span id={id("outputs-hint")}>{t("team_work.one_per_line")}</span>}
                error={errorText("expectedOutputs")} errorId={id("outputs-error")} className="workflow-step-wide">
                <Textarea id={id("outputs")} rows={2} required={outputsRequired} disabled={disabled} value={step.expectedOutputs ?? ""}
                  onChange={event => onChange({ expectedOutputs: event.target.value })}
                  {...described("expectedOutputs", "outputs", id("outputs-hint"))} />
              </Field>
            ) : null}
          </div>

          <div className="workflow-step-policy">
            <label className="workflow-step-flag">
              <Checkbox
                checked={step.requiresApproval}
                disabled={disabled}
                onCheckedChange={(value) => onChange({ requiresApproval: value === true })}
              />
              <span>{t("workflow.requires_approval")}</span>
            </label>
          </div>
        </> : null}
      </div>
    </li>
  );
}

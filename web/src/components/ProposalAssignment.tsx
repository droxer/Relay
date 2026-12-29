import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { ManagerFields, ProposalWorkflow } from "../domain-types/project-manager";

export type ProposalChoice = { id: string; displayName: string };

interface ProposalAssignmentProps {
  id: string;
  fields: ManagerFields;
  agents: ProposalChoice[];
  teams: ProposalChoice[];
  workflows: ProposalWorkflow[];
  stale: boolean;
  rationale?: string;
  onChange: (next: ManagerFields, version?: number) => void;
}

function assignmentValue(fields: ManagerFields, stale: boolean): string {
  if (stale) return "stale";
  if (fields.assignedWorkflowId) return `workflow:${fields.assignedWorkflowId}`;
  if (fields.assignedTeamId) return `team:${fields.assignedTeamId}`;
  return fields.assignedAgentId ?? "";
}

export function ProposalAssignment({
  id, fields, agents, teams, workflows, stale, rationale, onChange,
}: ProposalAssignmentProps): ReactElement {
  const { t } = useTranslation();
  const { assignedAgentId, assignedTeamId, assignedWorkflowId, ...rest } = fields;
  const workflow = workflows.find(item => item.id === assignedWorkflowId);
  const hasWorkflows = Boolean(workflows.length || assignedWorkflowId || assignedTeamId);

  function select(key: string): void {
    const picked = workflows.find(item => item.available && key === `workflow:${item.id}`);
    if (picked) return onChange({ ...rest, assignedWorkflowId: picked.id }, picked.version);
    const team = teams.find(item => key === `team:${item.id}`);
    if (team) return onChange({ ...rest, assignedTeamId: team.id });
    onChange({ ...rest, assignedAgentId: key || null });
  }
  return <div className="manager-field">
    <label htmlFor={id}>{t(hasWorkflows ? "project_manager.execution" : "project_manager.field_assignedAgentId")}</label>
    <select id={id} value={assignmentValue(fields, stale)} onChange={event => select(event.target.value)} aria-invalid={stale}>
      <option value="">{t("project_manager.none")}</option>
      {stale && <option disabled value="stale">{t("project_manager.workflow_reselect")}</option>}
      <optgroup label={t("project_manager.field_assignedAgentId")}>
        {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.displayName}</option>)}
        {assignedAgentId && !agents.some(a => a.id === assignedAgentId) &&
          <option disabled value={assignedAgentId}>{t("project_manager.agent_unavailable")}</option>}
      </optgroup>
      {teams.length > 0 && <optgroup label={t("project_manager.field_assignedTeamId")}>
        {teams.map(team => <option key={team.id} value={`team:${team.id}`}>{team.displayName}</option>)}
      </optgroup>}
      {workflows.length > 0 && <optgroup label={t("project_manager.workflow")}>
        {workflows.map(item => <option key={item.id} value={`workflow:${item.id}`} disabled={!item.available}>
          {t("project_manager.workflow")} · {item.name}
        </option>)}
      </optgroup>}
    </select>
    {stale && <span role="alert">{t("project_manager.workflow_changed")}</span>}
    {!stale && workflow && <small>{workflow.workflowSteps.map((step, index) => {
      const separator = step.parallelWithPrevious ? " + " : " → ";
      const approval = step.requiresApproval ? ` (${t("project_manager.human_approval")})` : "";
      return (index === 0 ? "" : separator) + step.name + approval;
    }).join("")}</small>}
    {rationale && <small>{t("project_manager.rationale", { reason: rationale })}</small>}
  </div>;
}

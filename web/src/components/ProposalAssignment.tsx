import { useTranslation } from "react-i18next";
import type { ManagerFields, ProposalWorkflow } from "../domain-types/project-manager";

type Choice = { id: string; displayName: string };

export function ProposalAssignment({ id, fields, agents, teams, workflows, stale, rationale, onChange }: {
  id: string; fields: ManagerFields; agents: Choice[]; teams: Choice[]; workflows: ProposalWorkflow[];
  stale: boolean; rationale?: string; onChange: (next: ManagerFields, version?: number) => void;
}) {
  const { t } = useTranslation();
  const { assignedAgentId, assignedTeamId, assignedWorkflowId, ...rest } = fields;
  const workflow = workflows.find(item => item.id === assignedWorkflowId);
  const hasWorkflows = Boolean(workflows.length || assignedWorkflowId || assignedTeamId);
  const value = stale ? "stale" : assignedWorkflowId ? `workflow:${assignedWorkflowId}`
    : assignedTeamId ? `team:${assignedTeamId}` : assignedAgentId ?? "";
  function select(key: string) {
    const picked = workflows.find(item => item.available && key === `workflow:${item.id}`);
    if (picked) return onChange({ ...rest, assignedWorkflowId: picked.id }, picked.version);
    const team = teams.find(item => key === `team:${item.id}`);
    if (team) return onChange({ ...rest, assignedTeamId: team.id });
    onChange({ ...rest, assignedAgentId: key || null });
  }
  return <div className="manager-field">
    <label htmlFor={id}>{t(hasWorkflows ? "project_manager.execution" : "project_manager.field_assignedAgentId")}</label>
    <select id={id} value={value} onChange={event => select(event.target.value)} aria-invalid={stale}>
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
    {!stale && workflow && <small>{workflow.workflowSteps.map((step, i) =>
      (i === 0 ? "" : step.parallelWithPrevious ? " + " : " → ") + step.name +
      (step.requiresApproval ? ` (${t("project_manager.human_approval")})` : "")).join("")}</small>}
    {rationale && <small>{t("project_manager.rationale", { reason: rationale })}</small>}
  </div>;
}

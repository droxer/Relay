import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { ManagerFields } from "../domain-types/project-manager";
import type { ProposalChoice } from "./ProposalAssignment";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

interface ProposalFieldProps {
  id: string;
  name: string;
  value: ManagerFields[keyof ManagerFields];
  before?: ManagerFields;
  agents: ProposalChoice[];
  teams: ProposalChoice[];
  onChange: (value: string | string[] | null) => void;
}

function inputValue(name: string, text: string): string | string[] | null {
  if (name === "tags") return text.split(",").map(tag => tag.trim()).filter(Boolean);
  if (name === "title") return text;
  return text || null;
}

export function ProposalField({ id, name, value, before, agents, teams, onChange }: ProposalFieldProps): ReactElement {
  const { t } = useTranslation();
  const choices = name === "assignedAgentId" ? agents : teams;

  function previousValue(previous: ManagerFields[keyof ManagerFields]): string {
    if (previous == null || previous === "") return t("project_manager.none");
    if (name === "assignedAgentId" || name === "assignedTeamId") {
      return choices.find(choice => choice.id === previous)?.displayName ?? t("project_manager.agent_unavailable");
    }
    if (name === "priority") return t(`backlog.priorities.${String(previous)}`);
    return Array.isArray(previous) ? previous.join(", ") : String(previous);
  }

  function renderControl(): ReactElement {
    if (name === "description") {
      return <Textarea id={id} value={String(value ?? "")} onChange={event => onChange(event.target.value)} />;
    }
    if (name === "priority") {
      return <select id={id} value={String(value)} onChange={event => onChange(event.target.value)}>
        {["low", "normal", "high"].map(priority => <option key={priority} value={priority}>
          {t(`backlog.priorities.${priority}`, { defaultValue: priority })}
        </option>)}
      </select>;
    }
    if (name === "assignedAgentId" || name === "assignedTeamId") {
      const unavailable = value && !choices.some(choice => choice.id === value);
      return <select id={id} value={String(value ?? "")} onChange={event => onChange(event.target.value || null)}>
        <option value="">{t("project_manager.none")}</option>
        {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.displayName}</option>)}
        {unavailable && <option value={String(value)}>{t("project_manager.agent_unavailable")}</option>}
      </select>;
    }
    return <Input id={id} type={name === "dueDate" ? "date" : "text"}
      value={Array.isArray(value) ? value.join(", ") : String(value ?? "")}
      onChange={event => onChange(inputValue(name, event.target.value))} />;
  }

  return <div className="manager-field">
    <label htmlFor={id}>{t(`project_manager.field_${name}`)}</label>
    {before && name in before && <p className="manager-before">
      {t("project_manager.before", { value: previousValue(before[name as keyof ManagerFields]) })}
    </p>}
    {renderControl()}
  </div>;
}

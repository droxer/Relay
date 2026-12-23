import { useTranslation } from "react-i18next";
import type { UserAgent } from "../../types";

type Selection = { agentIds: string[]; arbiterAgentId: string; maxRounds: number };
export function DeliberationPicker({ agents, value, onChange, pending, disabled }: {
  agents: UserAgent[]; value: Selection | null; onChange: (value: Selection | null) => void; pending?: boolean; disabled: boolean;
}) {
  const { t } = useTranslation();
  const eligible = agents.filter(a => ["codex", "claude", "pi"].includes(a.executorKind));
  return <fieldset disabled={pending || disabled} className={`p-3 text-sm space-y-2${pending ? " invisible" : ""}`}>
    <label><input type="checkbox" checked={!!value} onChange={e => onChange(e.target.checked ? { agentIds: [], arbiterAgentId: "", maxRounds: 2 } : null)} /> {t("deliberation.enable")}</label>
    {value ? <>
      <p>{t("deliberation.hint")}</p>
      <div className="flex flex-wrap gap-3">{eligible.map(a => <label key={a.id}>
        <input type="checkbox" checked={value.agentIds.includes(a.id)} disabled={!value.agentIds.includes(a.id) && value.agentIds.length >= 12}
          onChange={e => { const ids = e.target.checked ? [...value.agentIds, a.id] : value.agentIds.filter(id => id !== a.id);
            onChange({ ...value, agentIds: ids, arbiterAgentId: ids.includes(value.arbiterAgentId) ? value.arbiterAgentId : ids[0] ?? "" }); }} /> {a.displayName}
      </label>)}</div>
      <label>{t("deliberation.arbiter")} <select value={value.arbiterAgentId} onChange={e => onChange({ ...value, arbiterAgentId: e.target.value })}>
        <option value="">{t("deliberation.choose")}</option>
        {eligible.filter(a => value.agentIds.includes(a.id)).map(a => <option key={a.id} value={a.id}>{a.displayName}</option>)}
      </select></label>{" "}
      <label>{t("deliberation.rounds")} <select value={value.maxRounds} onChange={e => onChange({ ...value, maxRounds: Number(e.target.value) })}>
        {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
      </select></label>
      {value.agentIds.length < 2 ? <p role="status">{t("deliberation.minimum")}</p> : null}
    </> : null}
  </fieldset>;
}

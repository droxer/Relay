import { useTranslation } from "react-i18next";
import type { RelayTask, UserAgent } from "../../types";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

type Settings = NonNullable<RelayTask["aiAcceptance"]>;

export function AiAcceptanceFields({ reviewers, value, disabled, onChange }: {
  reviewers: UserAgent[];
  value?: Settings;
  disabled: boolean;
  onChange: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  const settings = value ?? { agentId: "", maxReworks: 3 };
  const selected = reviewers.find(agent => agent.id === settings.agentId);
  return (
    <div className="grid min-w-0 gap-2 mt-2">
      <span>{t("backlog.ai_reviewer")}</span>
      <Select disabled={disabled || !reviewers.length} value={selected?.id ?? null}
        onValueChange={agentId => agentId && onChange({ ...settings, agentId })}>
        <SelectTrigger className="w-full" aria-label={t("backlog.ai_reviewer")}>
          <SelectValue>{() => selected?.displayName ?? t("backlog.ai_choose")}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {reviewers.map(agent => <SelectItem key={agent.id} value={agent.id}>{agent.displayName}</SelectItem>)}
        </SelectContent>
      </Select>
      {!selected && !disabled && (!reviewers.length || settings.agentId) ?
        <p role="alert" className="text-destructive">{t("backlog.ai_unavailable")}</p> : null}
      <label>{t("backlog.ai_criteria")}
        <Textarea rows={2} disabled={disabled} maxLength={2000} value={settings.criteria ?? ""}
          placeholder={t("backlog.ai_default")}
          onChange={event => onChange({ ...settings, criteria: event.target.value })} />
      </label>
      <span>{t("backlog.ai_limit")}</span>
      <Select disabled={disabled} value={String(settings.maxReworks ?? 3)}
        onValueChange={count => count && onChange({ ...settings, maxReworks: Number(count) })}>
        <SelectTrigger className="w-full" aria-label={t("backlog.ai_limit")}><SelectValue /></SelectTrigger>
        <SelectContent>
          {[1,2,3,4,5,6,7,8,9].map(count => <SelectItem key={count} value={String(count)}>{count}</SelectItem>)}
        </SelectContent>
      </Select>
      <p className="meta-text">{t("backlog.ai_fallback")}</p>
    </div>
  );
}

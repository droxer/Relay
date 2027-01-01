import { useProjectTestReport } from "../../hooks/mutations/useProjectTestReport";
import { useTranslation } from "react-i18next";
import type { RoutineReporting } from "relay-core";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { CHANNELS_ENABLED } from "../../lib/features";
import type { RoutineTaskFormState } from "../../lib/taskBoardForm";
import type { ProjectListItem } from "../../types";

const initial: RoutineReporting = {
  enabled: false, notifyChannels: false, mode: "relevant", instructions: "", notifyOnStart: false,
  notifyOnFailure: true, notifyOnAttention: true, notifyOnAutoPause: true,
};

export function ReportSettings({ project, form, onChange }: {
  project: ProjectListItem;
  form: RoutineTaskFormState;
  onChange: (form: RoutineTaskFormState) => void;
}) {
  const { t } = useTranslation();
  const settings = form.routineReporting ?? initial;
  const change = (patch: Partial<RoutineReporting>) => onChange({ ...form, routineReporting: { ...settings, ...patch } });
  const test = useProjectTestReport(project.id);
  if (!project.botAgent || !project.botAgentId) return null;
  const channels = [project.feishuIntegrationId && "Feishu", project.telegramIntegrationId && "Telegram"].filter(Boolean);
  const connected = CHANNELS_ENABLED && channels.length > 0;
  const notify = settings.enabled && settings.notifyChannels;
  const muted = project.automationReportsEnabled === false;
  return <section className="grid gap-2" aria-label={t("reports.title")}>
    {connected && <div className="routine-toggle">
      <span className="routine-toggle-text label-stack">
        {t("reports.enable")}
        <span className="adm-form-hint">{project.botName} · {channels.join(" + ")}</span>
      </span>
      <Switch name="routine-channel-notifications" aria-label={t("reports.enable")} checked={notify}
        disabled={muted && !notify} onCheckedChange={checked => change({ enabled: checked, notifyChannels: checked })} />
    </div>}
    {muted && <a className="adm-form-hint" href={`/projects/${project.id}`}>{t("reports.muted")}</a>}
    <details>
      <summary className="cursor-pointer font-medium">{t("reports.title")}{settings.enabled ? ` · ${t("reports." + settings.mode)}` : ""}</summary>
      <div className="grid gap-3 py-2">
        {(!connected || !notify) && <label className="flex items-center gap-2 cursor-pointer">
          <Checkbox
            checked={settings.enabled && !settings.notifyChannels}
            disabled={muted && !settings.enabled}
            onCheckedChange={checked => change({ enabled: Boolean(checked), notifyChannels: false })}
          />
          <span>{t("reports.relayOnly")}</span>
        </label>}
        {settings.enabled && <>
          <fieldset className="grid gap-2">
            <legend className="adm-form-legend">{t("reports.mode")}</legend>
            <RadioGroup
              aria-label={t("reports.mode")}
              value={settings.mode}
              onValueChange={value => change({ mode: value as RoutineReporting["mode"] })}
            >
              {(["always", "relevant", "exceptions"] as const).map(mode =>
                <label key={mode} className="flex items-center gap-2 cursor-pointer">
                  <RadioGroupItem value={mode} />
                  <span>{t("reports." + mode)}</span>
                </label>)}
            </RadioGroup>
          </fieldset>
          <label className="grid gap-1">
            {t("reports.instructions")}
            <Textarea rows={3} maxLength={2000} value={settings.instructions}
              placeholder={t("reports.example")} onChange={event => change({ instructions: event.target.value })} />
          </label>
          {(["notifyOnFailure", "notifyOnAttention", "notifyOnAutoPause", "notifyOnStart"] as const).map(key =>
            <label key={key} className="flex items-center gap-2 cursor-pointer">
              <Checkbox checked={settings[key]} onCheckedChange={checked => change({ [key]: Boolean(checked) })} />
              <span>{t("reports." + key)}</span>
            </label>)}
          {connected && notify && <Button type="button" variant="outline" disabled={muted || test.isPending}
            onClick={() => test.mutate()}>{t("reports.test")}</Button>}
          {test.isSuccess && <span role="status">{test.data.relink.length
            ? test.data.relink.join(", ") + " · " + t("reports.relink")
            : t("reports.queued")}</span>}
          {test.isError && <Alert>{t("reports.error")}</Alert>}
        </>}
      </div>
    </details>
  </section>;
}

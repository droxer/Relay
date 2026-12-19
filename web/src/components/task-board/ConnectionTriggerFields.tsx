import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { listDaemonNodes } from "../../api";
import { getConnectionGrants, getConnectionTriggerStatus, listConnections, previewConnectionFilter, type ConnectionGrant } from "../../api-client/connections";
import { computerId } from "../../lib/createAgent";
import { taskWorkspaceHref } from "../../lib/workspaceScope";
import { NODES_QUERY_KEY } from "../../hooks/useRelayData";
import type { TaskBoardFormState } from "../../lib/taskBoardForm";
import type { RoutineTrigger, UserAgent } from "../../types";

type Trigger = Extract<RoutineTrigger, { kind: "connection" }>;

function choices(grants: ConnectionGrant[]) {
  return grants.flatMap(grant => grant.resources.flatMap(resource => {
    const events: Trigger["on"][] = grant.actions.includes("github.list_issues") ? ["new_issue", "issue_state"]
      : grant.actions.includes("gmail.list_messages") ? ["new_mail"] : [];
    return events.map(on => ({ kind: "connection" as const, connectionId: grant.connectionId, resource, on }));
  }));
}

function keyOf({ connectionId, resource, on }: Trigger) {
  return JSON.stringify([connectionId, resource, on]);
}

export function useWorkAccess(form: TaskBoardFormState, identity: string | undefined | null, agents: UserAgent[]) {
  const kind = form.variant === "routine" ? "automation" : "task";
  const saved = useQuery({
    queryKey: ["connections", "grants", kind, form.id], enabled: Boolean(form.id),
    queryFn: () => getConnectionGrants(kind, form.id!),
  });
  const grants = form.connectionGrants ?? saved.data?.grants ?? [];
  const nodes = useQuery({
    queryKey: NODES_QUERY_KEY, enabled: Boolean(identity && grants.length),
    queryFn: async ({ signal }) => (await listDaemonNodes(undefined, signal)).nodes ?? [],
  });
  const candidates = nodes.data?.filter(node => (node.lastSeenAt || node.online) && computerId(node) === identity) ?? [];
  const needsAdapter = agents.some(agent => !["claude", "codex"].includes(agent.executorKind));
  const unsupported = grants.length && candidates.length && !candidates.some(node =>
    node.capabilities?.includes("service-connections") && (!needsAdapter || node.capabilities.includes("connection-adapters")));
  const trigger = form.variant === "routine" && form.routineTriggers.find(item => item.kind === "connection");
  const missing = trigger && !choices(grants).some(option => keyOf(option) === keyOf(trigger));
  const warning = unsupported ? "composer.connections_client_outdated" : missing ? "connections.trigger_required" : null;
  return { grants, warning };
}

export function ConnectionTriggerFields({ trigger, grants, automationId, onChange }: {
  trigger: Trigger; grants: ConnectionGrant[]; automationId?: string; onChange: (next: Trigger) => void;
}) {
  const { t } = useTranslation();
  const records = useQuery({ queryKey: ["connections", "list"], queryFn: listConnections });
  const options = choices(grants);
  const current = options.find(option => keyOf(option) === keyOf(trigger));
  const field = trigger.on === "new_mail" ? "sender" : "label";
  const optionLabel = (option: Trigger) => {
    const connectionLabel = records.data?.connections.find(c => c.id === option.connectionId)?.label;
    return [
      t(`connections.${option.on}`),
      connectionLabel,
      option.on !== "new_mail" ? option.resource : null,
    ].filter(Boolean).join(" · ");
  };
  return <fieldset className="adm-form-section">
    <legend className="adm-form-legend">{t("automation.kinds.connection")}</legend>
    <Select value={current ? keyOf(current) : null} onValueChange={value => {
      if (!value) return;
      const next = options.find(option => keyOf(option) === value);
      if (next) onChange(next);
    }}>
      <SelectTrigger className="w-full" disabled={!options.length} aria-label={t("connections.event")}>
        <SelectValue placeholder={t("connections.event")}>
          {current ? optionLabel(current) : undefined}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>{options.map(option => {
        const label = optionLabel(option);
        return <SelectItem key={keyOf(option)} value={keyOf(option)} label={label}>{label}</SelectItem>;
      })}</SelectContent>
    </Select>
    {current && <Field label={t(`connections.${field}_filter`)}>
      <Input value={trigger[field] ?? ""} maxLength={200}
        onChange={event => onChange({ ...trigger, [field]: event.target.value || undefined })} />
    </Field>}
    {current && <ConnectionFilterPreview key={JSON.stringify(trigger)} trigger={trigger} />}
    {automationId && <ConnectionTriggerStatus automationId={automationId} />}
  </fieldset>;
}

function ConnectionTriggerStatus({ automationId }: { automationId: string }) {
  const { t, i18n } = useTranslation();
  const status = useQuery({
    queryKey: ["connections", "trigger-status", automationId],
    queryFn: ({ signal }) => getConnectionTriggerStatus(automationId, signal),
    refetchInterval: 30_000,
    retry: false,
  });
  if (status.isPending) return null;
  const data = status.data;
  if (!data) return <p role="status">{t("connections.trigger_status_unavailable")}</p>;
  const date = (value: string) => new Date(value).toLocaleString(i18n.resolvedLanguage);
  return <div className="grid gap-1">
    <strong>{t("connections.saved_trigger_status")}</strong>
    <p>{t(!data.active ? "connections.trigger_paused" : data.baselineReady
      ? "connections.trigger_watching" : "connections.trigger_baseline")}</p>
    {data.checkedAt && <p>{t("connections.trigger_checked", { time: date(data.checkedAt) })}</p>}
    {data.lastErrorAt && <p>{t("connections.trigger_poll_error", { time: date(data.lastErrorAt) })}</p>}
    {data.matched !== null && <p>{t("connections.trigger_counts", { matched: data.matched, filtered: data.filtered ?? 0 })}</p>}
    {data.pending && <p>{t("connections.trigger_pending")}</p>}
    {data.lastRunId && <a className="underline" href={taskWorkspaceHref({ id: automationId, isRoutine: true, projectId: data.projectId ?? undefined }, data.computerId, data.lastRunId)}>
      {t("connections.trigger_latest_run")}
    </a>}
  </div>;
}

function ConnectionFilterPreview({ trigger }: { trigger: Trigger }) {
  const { t } = useTranslation();
  const [sample, setSample] = useState("");
  const mail = trigger.on === "new_mail";
  const preview = useMutation({ mutationFn: (value: string) => previewConnectionFilter(
    trigger.on, (mail ? trigger.sender : trigger.label) ?? "", value,
  ) });
  return <details>
    <summary>{t("connections.trigger_preview")}</summary>
    <label>{t(mail ? "connections.trigger_sample_sender" : "connections.trigger_sample_label")}
      <Input value={sample} maxLength={200} onChange={event => { setSample(event.target.value); preview.reset(); }} />
    </label>
    <Button type="button" variant="outline" disabled={!sample.trim() || preview.isPending}
      onClick={() => preview.mutate(sample)}>{t("connections.trigger_test")}</Button>
    <p role="status">{preview.isSuccess ? t(preview.data.matches ? "connections.trigger_matches" : "connections.trigger_no_match") : ""}</p>
    {preview.isError && <p role="alert">{t("connections.trigger_preview_failed")}</p>}
  </details>;
}

"use client";

import "../styles/features/backlog-list.css";
import "../styles/project-bot.css";

import { ProjectReportLink } from "./ProjectReportLink";
import { useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import type { ProjectChannelBoundProject, ProjectChannelConnection } from "../api-client/project-manager";
import { useProjectChannelOptions, type ProjectChannelProvider } from "../hooks/useProjectChannelOptions";
import { CHANNELS_ENABLED } from "../lib/features";
import { navigateToAppPath } from "../lib/appRoute";
import { Field } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useSetProjectBotMutation } from "../hooks/mutations/useProjectMutations";
import type { CreateAgentInput, ProjectListItem } from "../types";
import { useDialogs } from "@/components/ui/DialogProvider";
import { CreateAgentDialog } from "./agents/CreateAgentDialog";
import { ProviderAvatar } from "./admin/ChannelPrimitives";

interface ProjectChannelState {
  provider: ProjectChannelProvider;
  label: string;
  isLoading: boolean;
  errorMessage: string | null;
  connections: ProjectChannelConnection[];
  duplicateNames: Set<string>;
  selected: string;
  effectiveValue: string;
  staleSelected: boolean;
  changed: boolean;
  value: string | null | undefined;
  setChoice: (value: string) => void;
}

function formatBoundTarget(bound: ProjectChannelBoundProject): string {
  return bound.botName ? `${bound.name} (@${bound.botName})` : bound.name;
}

export function ProjectBotDrawer({
  project,
  onClose,
}: {
  project: ProjectListItem;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useDialogs();
  const [initial] = useState(project);
  const mutation = useSetProjectBotMutation();
  const feishu = useProjectChannel("feishu", initial);
  const telegram = useProjectChannel("telegram", initial);
  const channels = [feishu, telegram];
  const [recovery, setRecovery] = useState(initial.taskRecoveryMode ?? "assisted");
  const [taskUpdates, setTaskUpdates] = useState(initial.taskUpdatesEnabled ?? false);
  const [reporting, setReporting] = useState(initial.automationReportsEnabled ?? true);
  const channelChanged = recovery !== (initial.taskRecoveryMode ?? "assisted")
    || taskUpdates !== (initial.taskUpdatesEnabled ?? false)
    || feishu.changed || telegram.changed || reporting !== (initial.automationReportsEnabled ?? true);
  const isLoading = feishu.isLoading || telegram.isLoading;
  const errorMessage = feishu.errorMessage ?? telegram.errorMessage;
  const hasAnyOptions = channels.some(
    (channel) => channel.connections.length > 0 || Boolean(channel.selected),
  );

  function openChannelsPage(event: MouseEvent<HTMLAnchorElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
      return;
    }
    event.preventDefault();
    onClose();
    void navigateToAppPath("/channels");
  }

  const channelField = CHANNELS_ENABLED ? (
    <Field
      label={t("nav.channels")}
      optional={t("admin.v2.optional")}
      wrapper="div"
      hint={hasAnyOptions ? t("admin.v2.channel_hint") : undefined}
      error={errorMessage ?? undefined}
    >
      {isLoading ? (
        <div className="project-bot-channels project-bot-channels--loading" aria-busy="true" aria-label={t("admin.loading")}>
          <div className="project-bot-channel-skeleton" />
          <div className="project-bot-channel-skeleton" />
        </div>
      ) : hasAnyOptions ? (
        <div className="project-bot-channels" role="group" aria-label={t("nav.channels")}>
          {channels.map((channel) => (
            <ProjectChannelRow
              key={channel.provider}
              projectId={initial.id}
              channel={channel}
              busy={mutation.isPending}
            />
          ))}
        </div>
      ) : !errorMessage ? (
        <div className="project-bot-channels-empty">
          <p>{t("admin.v2.channel_hint")}</p>
          <a className="project-bot-channels-link" href="/channels" onClick={openChannelsPage}>
            {t("nav.channels")}
          </a>
        </div>
      ) : null}
    </Field>
  ) : null;

  async function save(agent: CreateAgentInput | null) {
    if (mutation.isPending) return;
    if (!agent && !await confirm({
      title: t("project_manager.delete_bot"),
      message: t("project_manager.delete_hint", { name: initial.botName }),
      confirmLabel: t("project_manager.delete_bot"),
      tone: "danger",
    })) return;
    await mutation.mutateAsync({
      id: initial.id,
      agent,
      version: initial.version,
      feishuIntegrationId: feishu.value,
      telegramIntegrationId: telegram.value,
      automationReportsEnabled: reporting,
      taskUpdatesEnabled: taskUpdates,
      taskRecoveryMode: agent ? recovery : undefined,
    });
    if (!agent) onClose();
  }

  const settings = <>
    <p className="adm-form-hint">{t("project_manager.bot_hint")}</p>
    {channelField}
    <Field label={t("reports.task_recovery")} wrapper="div" hint={t(`reports.recovery_${recovery}_hint`)}>
      <Select value={recovery} disabled={mutation.isPending} onValueChange={(value) => {
        if (value === "notify" || value === "assisted" || value === "autonomous") setRecovery(value);
      }}>
        <SelectTrigger aria-label={t("reports.task_recovery")}>
          <SelectValue>{t(`reports.recovery_${recovery}`)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {(["notify", "assisted", "autonomous"] as const).map((mode) => (
            <SelectItem key={mode} value={mode}>{t(`reports.recovery_${mode}`)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
    <div className="routine-toggle">
      <span className="routine-toggle-text label-stack">
        {t("reports.task_updates")}
        <span className="adm-form-hint">{t("reports.task_updates_hint")}</span>
      </span>
      <Switch checked={taskUpdates} onCheckedChange={setTaskUpdates} aria-label={t("reports.task_updates")} />
    </div>
    <div className="routine-toggle">
      <span className="routine-toggle-text label-stack">
        {t("reports.master")}
        <ProjectReportLink projectId={initial.id} />
      </span>
      <Switch checked={reporting} onCheckedChange={setReporting} aria-label={t("reports.master")} />
    </div>
  </>;

  return (
    <CreateAgentDialog
      open
      userId={initial.ownerUserId}
      projectBot={{ project: initial, save, channelField: settings, channelChanged }}
      onClose={onClose}
    />
  );
}

function ProjectChannelRow({
  projectId,
  channel,
  busy,
}: {
  projectId: string;
  channel: ProjectChannelState;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const { provider, label, connections, duplicateNames, selected, effectiveValue, staleSelected, setChoice } = channel;
  const isBoundElsewhere = (item: ProjectChannelConnection) =>
    Boolean(item.boundProject && item.boundProject.id !== projectId);
  const singleConnection = connections.length === 1 && !staleSelected ? connections[0] : null;
  const singleBoundElsewhere = singleConnection ? isBoundElsewhere(singleConnection) : false;
  const hasOptions = connections.length > 0 || Boolean(selected);
  const connectionLabel = (item: ProjectChannelConnection) =>
    duplicateNames.has(item.name) ? `${item.name} · ${item.id}` : item.name;

  return (
    <div className="project-bot-channel-row">
      <div className="project-bot-channel-info">
        <ProviderAvatar provider={provider} />
        <div className="project-bot-channel-text">
          <span className="project-bot-channel-name primary-name truncate">{label}</span>
          {singleConnection ? (
            <span className="project-bot-channel-meta truncate meta-text">{singleConnection.name}</span>
          ) : staleSelected && effectiveValue === selected ? (
            <span className="project-bot-channel-meta truncate meta-text project-bot-channel-meta--warn">
              {t("admin.v2.channel_inactive")}
            </span>
          ) : null}
        </div>
      </div>

      {!hasOptions ? (
        <span className="project-bot-channel-unavailable muted-meta whitespace-nowrap">{t("admin.v2.channel_off")}</span>
      ) : singleConnection && singleBoundElsewhere && singleConnection.boundProject ? (
        <span
          className="project-bot-channel-bound-pill"
          title={t("admin.v2.channel_bound_to_project", { project: formatBoundTarget(singleConnection.boundProject) })}
        >
          {t("admin.v2.channel_bound_to_project", { project: formatBoundTarget(singleConnection.boundProject) })}
        </span>
      ) : singleConnection ? (
        <Switch
          aria-label={label}
          checked={effectiveValue === singleConnection.id}
          onCheckedChange={(checked) => setChoice(checked ? singleConnection.id : "")}
          disabled={busy}
        />
      ) : (
        <Select
          value={effectiveValue}
          onValueChange={(next) => setChoice(next ?? "")}
          disabled={busy}
        >
          <SelectTrigger size="sm" className="project-bot-channel-select" aria-label={label}>
            <SelectValue>
              {(value: string | null) => {
                if (!value) return t("admin.v2.channel_off");
                const match = connections.find((item) => item.id === value);
                if (match) return connectionLabel(match);
                return t("admin.v2.channel_inactive");
              }}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false} className="project-bot-channel-select-content">
            <SelectItem value="">{t("admin.v2.channel_off")}</SelectItem>
            {staleSelected ? (
              <SelectItem value={selected} disabled>
                {t("admin.v2.channel_inactive")}
              </SelectItem>
            ) : null}
            {connections.map((item) => {
              const boundElsewhere = isBoundElsewhere(item);
              const boundLabel = boundElsewhere && item.boundProject
                ? t("admin.v2.channel_bound_to_project", { project: formatBoundTarget(item.boundProject) })
                : null;
              return (
                <SelectItem key={item.id} value={item.id} disabled={boundElsewhere}>
                  <span className="project-bot-channel-option label-stack">
                    <span className="project-bot-channel-option-name truncate">{connectionLabel(item)}</span>
                    {boundLabel ? (
                      <span className="project-bot-channel-bound-tag truncate muted-meta">{boundLabel}</span>
                    ) : null}
                  </span>
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}

function useProjectChannel(provider: ProjectChannelProvider, initial: ProjectListItem): ProjectChannelState {
  const options = useProjectChannelOptions(initial, provider);
  const [choice, setChoice] = useState<string>();
  const selected = options.data?.selected ?? "";
  const effectiveValue = choice ?? selected;
  const changed = choice !== undefined && choice !== selected;
  const connections = options.data?.connections ?? [];
  const names = new Set<string>();
  const duplicateNames = new Set<string>();
  for (const { name } of connections) {
    if (names.has(name)) duplicateNames.add(name);
    names.add(name);
  }
  const staleSelected = Boolean(selected) && !connections.some((item) => item.id === selected);

  return {
    provider,
    label: provider === "feishu" ? "Feishu / 飞书" : "Telegram",
    isLoading: options.isLoading,
    errorMessage: options.isError ? options.error.message : null,
    connections,
    duplicateNames,
    selected,
    effectiveValue,
    staleSelected,
    changed,
    value: changed ? choice || null : undefined,
    setChoice,
  };
}

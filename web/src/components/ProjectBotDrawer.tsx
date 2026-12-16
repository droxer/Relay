"use client";

import { useQuery } from "@tanstack/react-query";
import { channelOptions } from "../api-client/project-manager";
import { CHANNELS_ENABLED } from "../lib/features";
import { Field } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useRelayMutations } from "../hooks/useRelayMutations";
import type { CreateAgentInput, ProjectListItem } from "../types";
import { useDialogs } from "@/components/ui/DialogProvider";
import { CreateAgentDialog } from "./agents/CreateAgentDialog";

export function ProjectBotDrawer({ project, onClose }: { project: ProjectListItem; onClose: () => void }) {
  const { t } = useTranslation();
  const { confirm } = useDialogs();
  const [initial] = useState(project);
  const { setProjectBotMutation: mutation } = useRelayMutations();
  const feishu = useProjectChannel("feishu", initial, mutation.isPending);
  const telegram = useProjectChannel("telegram", initial, mutation.isPending);
  const channelChanged = feishu.changed || telegram.changed;
  const channelField = CHANNELS_ENABLED && <>{feishu.field}{telegram.field}</>;
  async function save(agent: CreateAgentInput | null) {
    if (mutation.isPending) return;
    if (!agent && !await confirm({
      title: t("project_manager.delete_bot"),
      message: t("project_manager.delete_hint", { name: initial.botName }),
      confirmLabel: t("project_manager.delete_bot"),
      tone: "danger",
    })) return;
    await mutation.mutateAsync({ id: initial.id, agent, version: initial.version,
      feishuIntegrationId: feishu.value, telegramIntegrationId: telegram.value });
    if (!agent) onClose();
  }
  return <CreateAgentDialog open userId={initial.ownerUserId} projectBot={{ project: initial, save, channelField, channelChanged }} onClose={onClose} />;
}

function useProjectChannel(provider: "feishu" | "telegram", initial: ProjectListItem, busy: boolean) {
  const { t } = useTranslation();
  const options = useQuery({
    queryKey: ["channel-project", provider, initial.id, initial.version],
    queryFn: ({ signal }) => channelOptions(initial.id, provider, signal),
    enabled: CHANNELS_ENABLED,
  });
  const [choice, setChoice] = useState<string>();
  const selected = options.data?.selected ?? "";
  const channelChanged = choice !== undefined && choice !== selected;
  const connections = options.data?.connections ?? [];
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of connections) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const channelField = CHANNELS_ENABLED && (
    <Field label={provider === "feishu" ? "Feishu / 飞书" : "Telegram"} wrapper="div" hint={t("admin.v2.channel_hint")}>
      {options.isError ? <small role="alert">{options.error.message}</small> : null}
      {connections.length || selected ? (
        <RadioGroup<string> aria-label={provider === "feishu" ? "Feishu" : "Telegram"} value={choice ?? selected} onValueChange={setChoice} disabled={busy}>
          <label><RadioGroupItem value="" /> {t("admin.v2.channel_off")}</label>
          {selected && !connections.some(item => item.id === selected) ? (
            <label><RadioGroupItem value={selected} disabled /> {t("admin.v2.channel_inactive")}</label>
          ) : null}
          {connections.map(item => (
            <label key={item.id}>
              <RadioGroupItem value={item.id} /> {item.name}
              {duplicates.has(item.name) && <code className="break-all"> · {item.id}</code>}
            </label>
          ))}
        </RadioGroup>
      ) : null}
    </Field>
  );
  return { field: channelField, changed: channelChanged, value: channelChanged ? choice || null : undefined };
}

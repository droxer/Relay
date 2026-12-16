"use client";

import { useQuery } from "@tanstack/react-query";
import { feishuOptions } from "../api-client/project-manager";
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
  const options = useQuery({
    queryKey: ["feishu-project", initial.id, initial.version],
    queryFn: ({ signal }) => feishuOptions(initial.id, signal),
    enabled: CHANNELS_ENABLED,
  });
  const [choice, setChoice] = useState<string>();
  const selected = options.data?.selected ?? "";
  const channelChanged = choice !== undefined && choice !== selected;
  const connections = options.data?.connections ?? [];
  const channelField = CHANNELS_ENABLED && (
    <Field label="Feishu / 飞书" wrapper="div" hint={t("admin.v2.feishu_hint")}>
      {options.isError ? <small role="alert">{options.error.message}</small> : null}
      {connections.length || selected ? (
        <RadioGroup<string> aria-label="Feishu" value={choice ?? selected} onValueChange={setChoice} disabled={mutation.isPending}>
          <label><RadioGroupItem value="" /> {t("admin.v2.feishu_off")}</label>
          {selected && !connections.some(item => item.id === selected) ? (
            <label><RadioGroupItem value={selected} disabled /> {t("admin.v2.feishu_inactive")}</label>
          ) : null}
          {connections.map(item => <label key={item.id}><RadioGroupItem value={item.id} /> {item.name}</label>)}
        </RadioGroup>
      ) : null}
    </Field>
  );
  async function save(agent: CreateAgentInput | null) {
    if (mutation.isPending) return;
    if (!agent && !await confirm({
      title: t("project_manager.delete_bot"),
      message: t("project_manager.delete_hint", { name: initial.botName }),
      confirmLabel: t("project_manager.delete_bot"),
      tone: "danger",
    })) return;
    await mutation.mutateAsync({ id: initial.id, agent, version: initial.version,
      feishuIntegrationId: channelChanged ? choice || null : undefined });
    if (!agent) onClose();
  }
  return <CreateAgentDialog open userId={initial.ownerUserId} projectBot={{ project: initial, save, channelField, channelChanged }} onClose={onClose} />;
}

"use client";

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
  async function save(agent: CreateAgentInput | null) {
    if (mutation.isPending) return;
    if (!agent && !await confirm({
      title: t("project_manager.delete_bot"),
      message: t("project_manager.delete_hint", { name: initial.botName }),
      confirmLabel: t("project_manager.delete_bot"),
      tone: "danger",
    })) return;
    await mutation.mutateAsync({ id: initial.id, agent, version: initial.version });
    if (!agent) onClose();
  }
  return <CreateAgentDialog open userId={initial.ownerUserId} projectBot={{ project: initial, save }} onClose={onClose} />;
}

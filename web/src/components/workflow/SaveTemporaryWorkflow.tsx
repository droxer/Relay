import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { WorkflowRun } from "relay-core";
import { Button } from "@/components/ui/button";
import { useDialogs } from "@/components/ui/DialogProvider";
import { saveWorkflow } from "../../api-client/workflows";
import { useInvalidateWorkflows } from "../../hooks/useProjectWorkflows";

export function SaveTemporaryWorkflow({ run }: { run: WorkflowRun }) {
  const { t } = useTranslation();
  const { prompt, announce } = useDialogs();
  const invalidate = useInvalidateWorkflows();
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const snapshot = run.workflowSnapshot;
  if (run.status !== "completed" || !snapshot?.id.startsWith("temporary:") || !snapshot.workflowSteps?.length) return null;
  const { projectId, computerId, workflowSteps } = snapshot;
  async function save() {
    const name = (await prompt({
      title: t("auto_task.save"), message: t("auto_task.copy"),
      defaultValue: workflowSteps.map(step => step.name).join(" → ").slice(0, 200),
      confirmLabel: t(projectId ? "auto_task.project" : "workflow.save"),
    }))?.trim();
    if (name === undefined) return;
    if (!name || name.length > 200) {
      announce({ tone: "error", message: t(name ? "workflow.error_too_long" : "workflow.error_required", { limit: 200 }) });
      return;
    }
    setState("saving");
    try {
      const response = await saveWorkflow({ name, workflowSteps, projectId: projectId ?? null,
        ...(!projectId && typeof computerId === "string" ? { computerId } : {}) });
      setState("saved");
      void invalidate(response);
    } catch {
      setState("idle");
      announce({ tone: "error", message: t("auto_task.failed") });
    }
  }
  return <Button type="button" size="xs" variant="outline" disabled={state !== "idle"}
    loading={state === "saving"} onClick={() => void save()}>
    {t(state === "saved" ? "auto_task.saved" : "auto_task.save")}
  </Button>;
}

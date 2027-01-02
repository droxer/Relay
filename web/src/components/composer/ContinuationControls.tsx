import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { WorkflowAttemptResult } from "relay-core";
import type { workflowContinuation } from "../../lib/workflowRuns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export type AdditionalBudget = WorkflowAttemptResult["requiredBudget"];

export function ContinuationControls({ state, busy, act }: {
  state: NonNullable<ReturnType<typeof workflowContinuation>>;
  busy: boolean;
  act: (kind: "pause" | "resume" | "guide", answer?: string, budget?: AdditionalBudget) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [editing, setWriting] = useState(false);
  const writing = editing && !state.guided;
  const [note, setNote] = useState("");
  const [override, setBudget] = useState<AdditionalBudget>();
  const budget = override ?? state.budget;
  const invalid = (["extraMinutes", "extraTokens"] as const).some(key => state.budget?.[key] &&
    (!Number.isInteger(budget?.[key]) || (budget?.[key] ?? 0) < state.budget[key]!
      || (budget?.[key] ?? 0) > (key === "extraMinutes" ? 10080 : 100000000)));
  return <>
    {state.note && <p className="workflow-slip-reason">{state.note}</p>}
    {state.active && state.pauseRequested && <p className="workflow-slip-reason">{t("workflow.pause_pending")}</p>}
    {state.active && state.guided && <p className="workflow-slip-reason">{t("workflow.guidance_queued")}</p>}
    {(["extraMinutes", "extraTokens"] as const).map(key => state.budget?.[key] ?
      <label className="inline-cluster" key={key}>
        {t(key === "extraMinutes" ? "workflow.add_minutes" : "workflow.add_tokens")}
        <Input type="number" min={state.budget[key]} max={key === "extraMinutes" ? 10080 : 100000000}
          value={budget?.[key] || ""} disabled={busy}
          onChange={event => setBudget({ ...budget, [key]: Number(event.target.value) })} />
      </label> : null)}
    {writing && <Textarea autoFocus maxLength={4000} rows={2} value={note} disabled={busy}
      aria-label={t("workflow.guide")} placeholder={t("workflow.guide")} onChange={event => setNote(event.target.value)} />}
    <div className="workflow-review-actions">
      {state.active ? <>
        {!state.pauseRequested && <Button type="button" size="dense" variant="outline" disabled={busy}
          onClick={() => void act("pause")}>{t("workflow.pause")}</Button>}
        {writing && <Button type="button" size="dense" disabled={busy || !note.trim()}
          onClick={() => void act("guide", note.trim())}>{t("workflow.queue_guidance")}</Button>}
      </> : <Button type="button" size="dense" disabled={busy || invalid}
        onClick={() => void act("resume", writing ? note.trim() || undefined : undefined, budget)}>
        {t(state.budget ? "workflow.extend" : state.paused === "limit" ? "workflow.once" : "workflow.resume")}
      </Button>}
      {!writing && !state.guided && <Button type="button" size="dense" variant="ghost" disabled={busy}
        onClick={() => setWriting(true)}>{t("workflow.guide")}</Button>}
    </div>
  </>;
}

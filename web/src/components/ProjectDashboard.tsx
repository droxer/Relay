"use client";

import "../styles/dashboard.css";

import { skipToken, useQuery } from "@tanstack/react-query";
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useRelayMutations } from "../hooks/useRelayMutations";
import {
  PROJECT_ATTENTION_LIMIT,
  projectAttentionIssues,
  projectIssueMetrics,
} from "../lib/projectDashboard";
import { taskRef } from "../lib/taskRef";
import type { ProjectDashboardSummary, ProjectRecord, RelayTaskListItem } from "../types";
import { ICON, NavProjects, StatusOk } from "./icons";
import { ProjectGoalField } from "./ProjectFormFields";
import { formatDueDate } from "./task-board/BacklogChrome";
import { WorkspaceEmpty } from "./workspace/WorkspacePrimitives";

interface ProjectDashboardProps {
  /** Who runs the project (`ProjectManagerLine`). */
  steward?: ReactNode;
  /** A drafted proposal waiting on the owner (`ProjectSetupPanel`); it leads
   *  the page, since nothing else moves until it is applied or discarded. */
  review?: ReactNode;
  /** Suggestions from project agents. */
  proposals?: ReactNode;
  planning?: (empty: boolean) => ReactNode;
  confirmation?: ReactNode;
  tasks: RelayTaskListItem[];
  summary?: ProjectDashboardSummary;
  onOpenRecord: (taskId: string) => void;
  onOpenBoard: () => void;
}

/** The project at a glance: attention, progress, and what its agents propose. */
export function ProjectDashboard({ steward, review, proposals, planning, confirmation, tasks, summary, onOpenRecord, onOpenBoard }: ProjectDashboardProps) {
  const { t } = useTranslation();
  const metrics = useMemo(() => summary?.metrics ?? projectIssueMetrics(tasks), [summary, tasks]);
  const attention = useMemo(() => summary?.attention ?? projectAttentionIssues(tasks, undefined, Infinity), [summary, tasks]);
  /* Read from the cache only: whichever surface fetched the flow policy
     seeded it, and the dashboard does not poll for it on its own. */
  const { data: policy } = useQuery<{ wipLimit: number; scope: string }>({
    queryKey: ["task-flow-policy"],
    queryFn: skipToken,
  });

  const { data: usage } = useQuery<{ userId: string; occupied: number }>({
    queryKey: ["task-flow-usage"],
    queryFn: skipToken,
  });
  const capacity = policy && usage ? (
    <div className="project-dashboard-capacity">
      <p>{t("project.dashboard_user_wip", { count: usage.occupied, limit: policy.wipLimit })}</p>
      <Button type="button" variant="ghost" size="dense" onClick={onOpenBoard}>
        {t("project.dashboard_view_project_tasks")}
      </Button>
    </div>
  ) : null;

  const empty = metrics.total === 0;
  const plan = planning?.(empty);
  const emptyState = empty ? (
    plan ?? (review ? null : (
      <div className="project-dashboard-empty">
        <WorkspaceEmpty
          title={t("project.dashboard_empty")}
          hint={t("project.dashboard_empty_hint")}
          mark={<span className="project-mark" aria-hidden="true"><NavProjects size={ICON.md} /></span>}
        />
        <Button type="button" variant="outline" size="dense" onClick={onOpenBoard}>
          {t("project.dashboard_open_board")}
        </Button>
      </div>
    ))
  ) : null;

  return (
    <div className="project-dashboard">
      {confirmation}
      {review}
      {attention.length ? (
        <AttentionCard issues={attention} total={summary?.attentionTotal ?? attention.length} onOpenRecord={onOpenRecord} onOpenBoard={onOpenBoard} />
      ) : null}
      {steward}
      {empty ? null : <ProgressRail metrics={metrics} />}
      {capacity}
      {emptyState}
      {!empty && plan ? <div>{plan}</div> : null}
      {proposals}
    </div>
  );
}

export function ProjectTaskPlanning({ project, empty, onOpenBoard, onAssignLead }: {
  project: ProjectRecord;
  empty: boolean;
  onOpenBoard: () => void;
  onAssignLead: () => void;
}) {
  const { t } = useTranslation();
  const { startProjectSetupMutation, updateProjectMutation } = useRelayMutations();
  const [expanded, setExpanded] = useState(false);
  const [goal, setGoal] = useState("");
  const [intent, setIntent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const savedGoal = project.goal?.trim();
  const needsGoal = empty && !savedGoal;
  const hasContext = Boolean(savedGoal || project.description?.trim());

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !project.leadAgentId || (needsGoal && !goal.trim())) return;
    setBusy(true);
    setError(null);
    try {
      if (needsGoal) {
        await updateProjectMutation.mutateAsync({
          projectId: project.id,
          input: { goal: goal.trim(), expectedVersion: project.version },
          baseProject: project,
        });
      }
      await startProjectSetupMutation.mutateAsync({
        projectId: project.id,
        input: { mode: "plan", ...(intent.trim() ? { intent: intent.trim() } : {}) },
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!empty && !project.leadAgentId) return null;
  if (!empty && !expanded) {
    return <Button type="button" variant="outline" size="dense" onClick={() => setExpanded(true)}>{t("project.plan_next_tasks")}</Button>;
  }

  return (
    <Card render={<section />} className="project-dashboard-card">
      <CardHeader>
        <CardTitle render={<h2 />}>{t(empty ? "project.dashboard_empty" : "project.plan_next_tasks")}</CardTitle>
        {empty && savedGoal ? <CardDescription className="project-plan-goal">{savedGoal}</CardDescription> : null}
        {!project.leadAgentId ? <CardDescription>{t("project.plan_assign_lead_hint")}</CardDescription> : null}
      </CardHeader>
      <form className="project-setup-group" onSubmit={(event) => void start(event)}>
        {project.leadAgentId && (needsGoal || !empty) ? (
          <fieldset className="project-setup-group" disabled={busy}>
            {needsGoal ? <ProjectGoalField value={goal} onChange={setGoal} /> : (
              <Field label={t("project.plan_focus")}>
                <Textarea rows={2} maxLength={4000} value={intent} onChange={(event) => setIntent(event.target.value)}
                  placeholder={savedGoal || t("project.plan_focus_placeholder")} />
              </Field>
            )}
          </fieldset>
        ) : null}
        {error ? <p role="alert" className="text-destructive project-setup-error">{error}</p> : null}
        <div className="project-plan-actions">
          {project.leadAgentId ? (
            <Button type="submit" size="dense" loading={busy}
              disabled={busy || (needsGoal ? !goal.trim() : !hasContext && !intent.trim())}>
              {t(empty ? needsGoal ? "project.plan_save_goal" : "project.plan_from_goal" : "project.plan_draft")}
            </Button>
          ) : (
            <Button type="button" size="dense" onClick={onAssignLead}>{t("project.plan_assign_lead")}</Button>
          )}
          {empty ? (
            <Button type="button" variant="ghost" size="dense" onClick={onOpenBoard}>{t("project.plan_create_manually")}</Button>
          ) : (
            <Button type="button" variant="ghost" size="dense" disabled={busy} onClick={() => setExpanded(false)}>{t("dialog.cancel")}</Button>
          )}
        </div>
      </form>
    </Card>
  );
}

export function ProjectTasksCreated({ titles, onOpenBoard, onDismiss }: {
  titles: string[];
  onOpenBoard: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const more = titles.length - 3;
  return (
    <div className="project-tasks-created">
      <StatusOk size={ICON.sm} aria-hidden="true" />
      <div className="project-tasks-created-copy" role="status">
        <strong>{t("project.tasks_created", { count: titles.length })}</strong>
        <p>{titles.slice(0, 3).join(" · ")}{more > 0 ? ` · ${t("project.tasks_created_more", { count: more })}` : ""}</p>
      </div>
      <div className="project-plan-actions">
        <Button type="button" variant="outline" size="dense" onClick={onOpenBoard}>{t("project.view_tasks")}</Button>
        <Button type="button" variant="ghost" size="dense" onClick={onDismiss}>{t("project.setup_dismiss")}</Button>
      </div>
    </div>
  );
}

function ProgressRail({ metrics }: { metrics: ProjectDashboardSummary["metrics"] }) {
  const { t } = useTranslation();
  const completedPercent = Math.round((metrics.done / metrics.total) * 100);
  const counts = [
    { key: "total", value: metrics.total },
    { key: "active", value: metrics.active },
    { key: "blocked", value: metrics.blocked, warning: metrics.blocked > 0 },
    { key: "overdue", value: metrics.overdue, warning: metrics.overdue > 0 },
  ];
  return (
    <div className="project-progress" role="group" aria-label={t("backlog.metrics")}>
      <div className="project-progress-completion">
        <span>{t("project.dashboard_completed_share", { percent: completedPercent })}</span>
        <span className="adm-dash-bar" aria-hidden="true">
          <span className="adm-dash-bar-seg tone-good" style={{ flexBasis: `${completedPercent}%` }} />
        </span>
      </div>
      <dl className="project-progress-counts">
        {counts.map(({ key, value, warning }) => (
          <div key={key} data-warning={warning || undefined}>
            <dt>{t(`backlog.metric_${key}`)}</dt>
            <dd className="tnum">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function AttentionCard({
  issues,
  total,
  onOpenRecord,
  onOpenBoard,
}: {
  issues: ProjectDashboardSummary["attention"];
  total: number;
  onOpenRecord: (taskId: string) => void;
  onOpenBoard: () => void;
}) {
  const { t } = useTranslation();
  const shown = issues.slice(0, PROJECT_ATTENTION_LIMIT);
  const hidden = total - shown.length;
  return (
    <Card render={<section />} className="project-dashboard-card">
      <CardHeader>
        <CardTitle render={<h2 />}>{t("project.dashboard_attention")}</CardTitle>
      </CardHeader>
      <ul className="project-dashboard-attention">
        {shown.map(({ task, reason, overdue }) => (
          <li key={task.id}>
            <button
              type="button"
              className="project-dashboard-attention-row tone-bad"
              onClick={() => onOpenRecord(task.id)}
            >
              <span className="project-dashboard-attention-dot" aria-hidden="true" />
              <span className="project-dashboard-attention-title" title={task.title}>
                <span className="code project-dashboard-attention-ref" translate="no">{taskRef(task)}</span>
                {task.title}
              </span>
              <span className="project-dashboard-attention-reason">
                {[
                  reason === "blocked" ? t("backlog.statuses.blocked") : null,
                  overdue && task.dueDate ? `${t("backlog.metric_overdue")} ${formatDueDate(task.dueDate)}` : null,
                ].filter(Boolean).join(" · ")}
              </span>
              {reason === "blocked" && task.blockerReason ? (
                <span className="project-dashboard-attention-detail">{task.blockerReason}</span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
      {/* The way to the rest appears only when the card held some back; with
          nothing hidden it repeated the Tasks tab one row above it. */}
      {hidden > 0 ? (
        <CardFooter className="border-t adm-dash-health-footer">
          <CardDescription render={<span />}>
            {t("project.dashboard_attention_more", { count: hidden })}
          </CardDescription>
          <Button variant="ghost" size="dense" onClick={onOpenBoard}>
            {t("project.dashboard_open_board")}
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}

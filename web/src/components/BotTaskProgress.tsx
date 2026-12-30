import "../styles/features/bot-task-progress.css";
import { useTranslation } from "react-i18next";
import type { TaskProgressRow } from "../api";
import { taskHref, type OpenTaskRecord } from "../hooks/useTaskThreadLifecycle";
import { taskRef } from "../lib/taskRef";
import { ArtifactPlan, ChevronDownIcon, ICON, RowOpen } from "./icons";
import { TaskStatusIcon } from "./TaskStatusIcon";

export function BotTaskProgress({ ids, tasks, onOpen }: {
  ids: string[];
  tasks: ReadonlyMap<string, TaskProgressRow>;
  onOpen: OpenTaskRecord;
}) {
  const { t, i18n } = useTranslation();
  const visible = ids.flatMap(id => tasks.get(id) ?? []);
  if (!visible.length) return null;
  const rows = visible.map(task => (
    <a key={task.id} href={taskHref(task)} onClick={event => {
      if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onOpen({ taskId: task.id, routineId: task.sourceRoutineId });
    }}>
      <span className="bot-task-title">
        {task.number != null && <code translate="no">{taskRef(task)}</code>}
        {task.title}
        <small>{task.detail || t("agent_stream.task_updated", {
          time: new Date(task.updatedAt).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short" }),
        })}</small>
      </span>
      <span className="bot-task-status" data-status={task.status}>
        <TaskStatusIcon status={task.status} />
        {t(`backlog.statuses.${task.status}`)}
      </span>
      <RowOpen size={ICON.md} aria-hidden="true" />
    </a>
  ));
  return (
    <div className="bot-task-progress">
      {rows.length === 1 ? rows : (
        <details open>
          <summary>
            <ArtifactPlan size={ICON.md} aria-hidden="true" />
            {t("agent_stream.task_progress")}
            <small aria-live="polite">{t("agent_stream.task_count", {
              done: visible.filter(task => task.status === "done").length, total: rows.length,
            })}</small>
            <ChevronDownIcon size={ICON.md} aria-hidden="true" />
          </summary>
          <div className="bot-task-rows">{rows}</div>
        </details>
      )}
    </div>
  );
}

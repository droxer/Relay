import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger, PopoverTitle, PopoverDescription } from "@/components/ui/popover";
import { TaskStatusIcon } from "../TaskStatusIcon";
import { FilterSource, ICON, MetaUpdated, StatusError, StatusInfo, StatusWarn } from "../icons";
import { taskHoldup } from "../../lib/taskExceptions";
import { waitingOnRefs } from "../../lib/taskPrerequisites";
import { TASKS_QUERY_KEY } from "../../hooks/useRelayData";
import type { RelayTaskListItem, RelayTaskSummary } from "../../types";

/**
 * One line naming what a task is held up on — the blocker, the question a
 * person owes it, or the prerequisites it waits for — drawn the same on the
 * board tile and every list row.
 *
 * A blocked task keeps the lane of the stage it was blocked from, so without
 * this the board showed it as ordinary work in progress and the list said
 * "Blocked" without ever saying why. The glyph and the status word carry the
 * tone; the reason stays in body ink so a red paragraph never shouts.
 */
export function TaskHoldupLine({ task, className, labeled = false, compact = false }: {
  task: RelayTaskListItem;
  className?: string;
  /** Spell the status word. A tile needs it — its lane names another stage —
   *  but a row already has a Status column (or a status band) beside it. */
  labeled?: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const holdup = taskHoldup(task);
  if (!holdup) return null;
  if (holdup.kind === "prerequisites") return <PrerequisiteHoldup task={task} className={className} labeled={labeled} compact={compact} />;
  const label = holdup.kind === "capacity" ? t("backlog.queued") : t(`backlog.statuses.${task.status}`);
  const text = holdup.kind === "capacity"
    ? t(task.dispatchOutcome?.code === "capacity_exhausted" ? "backlog.computer_capacity_wait" : "backlog.wip_wait")
    : holdup.text ?? t(holdup.kind === "blocked" ? "blocker.no_reason" : "blocker.no_question");
  return <HoldupDisclosure task={task} className={className} labeled={labeled} compact={compact} label={label} text={text} kind={holdup.kind} missing={!holdup.text} />;
}

/** Waiting on prerequisites: named by ref, from the task list the row came
 *  from — read from the cache, not subscribed, since the row re-renders
 *  with that list anyway. */
function PrerequisiteHoldup({ task, className, labeled, compact }: {
  task: RelayTaskListItem;
  className?: string;
  labeled: boolean;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const cached = queryClient.getQueryData<RelayTaskSummary[]>(TASKS_QUERY_KEY) ?? [];
  const tasks = new Map(cached.map((item) => [item.id, item]));
  const label = t("blocker.waiting_on_label");
  const text = t("blocker.waiting_on", { tasks: waitingOnRefs(task, tasks).join(", ") });
  return <HoldupDisclosure task={task} className={className} labeled={labeled} compact={compact} label={label} text={text} kind="prerequisites" />;
}

function CompactHoldupIcon({ kind }: { kind: string }) {
  if (kind === "blocked") return <StatusError size={ICON.sm} aria-hidden="true" />;
  if (kind === "waiting") return <StatusWarn size={ICON.sm} aria-hidden="true" />;
  if (kind === "capacity") return <MetaUpdated size={ICON.sm} aria-hidden="true" />;
  if (kind === "prerequisites") return <FilterSource size={ICON.sm} aria-hidden="true" />;
  return <StatusInfo size={ICON.sm} aria-hidden="true" />;
}

function HoldupDisclosure({ task, className, labeled, compact, label, text, kind, missing = false }: {
  task: RelayTaskListItem;
  className?: string;
  labeled: boolean;
  compact: boolean;
  label: string;
  text: string;
  kind: string;
  missing?: boolean;
}) {
  return (
    <Popover>
      <PopoverTrigger
        className={cn("task-holdup", compact && "task-holdup--compact", className)}
        data-kind={kind}
        aria-label={kind === "capacity" ? text : `${label}: ${text}`}
        onClick={(event) => event.stopPropagation()}
      >
        {compact ? <CompactHoldupIcon kind={kind} /> : (
          <>
            {kind === "prerequisites"
              ? <FilterSource size={ICON.sm} aria-hidden="true" />
              : <TaskStatusIcon status={task.status} />}
            {labeled ? <span className="task-holdup-label">{label}</span> : null}
            <span className={cn("task-holdup-text min-w-0 truncate", missing && "task-holdup-text--none")}>{text}</span>
          </>
        )}
      </PopoverTrigger>
      <PopoverContent align="start" className="task-holdup-popover" onClick={(event) => event.stopPropagation()}>
        <PopoverTitle>{label}</PopoverTitle>
        <PopoverDescription className="whitespace-pre-wrap break-words">{text}</PopoverDescription>
      </PopoverContent>
    </Popover>
  );
}

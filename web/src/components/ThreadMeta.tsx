"use client";

import "../styles/features/computer-presence.css";
import "../styles/features/chat.css";
import "../styles/features/thread-task-status.css";
import { useMemo, useState, type ReactNode } from "react";
import { useKeyChange } from "../hooks/useKeyChange";
import { useQueueClock } from "../hooks/useQueueClock";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { nodeOwnershipProfile } from "../lib/adminHelpers";
import { pathForAppState } from "../lib/appRoute";
import { computerId as stableComputerId } from "../lib/createAgent";
import { useProjectLookup } from "../hooks/useProjectLookup";
import type { DaemonNodeMonitorRecord, UserAgent, RelaySession, TaskStatus } from "../types";
import { MobileTopbarActions } from "./MobileTopbarSlot";
import { ThreadStatusBadge, threadActivityState } from "./ThreadStatusBadge";
import { TaskStatusIcon } from "./TaskStatusIcon";
import { ICON, NodeOwnershipIcon, StatusInfo, StatusWarn } from "./icons";

/** The task a thread is doing, as the header names it. */
export type ThreadTaskFact = {
  id: string;
  /** `#12` / `AUTO-3`. */
  ref: string;
  status: TaskStatus;
  /** Why it is blocked, while it is. */
  blockerReason?: string;
  /** This thread is the task's newest — the one its moves are made from. An
   *  older linked thread shows the task but never acts on it. */
  current: boolean;
  href: string;
  onOpen: () => void;
};

export function ThreadMeta({
  session,
  task,
  agentName,
  participants,
  computer,
  onOpenProject,
  taskStatus,
  mobileActive,
  liveProgressInTranscript = false,
}: {
  session: RelaySession;
  /** The task this thread works on, when it has one. */
  task?: ThreadTaskFact;
  /** The agent that last answered here, for a room the roster cannot name. */
  agentName?: string;
  /** The room, in join order. */
  participants: UserAgent[];
  computer: DaemonNodeMonitorRecord | null;
  onOpenProject: (projectId: string) => void;
  /** Where the task stands and how it got there, opened from its chip. */
  taskStatus?: ReactNode;
  mobileActive: boolean;
  /** The open transcript is already showing the active run's progress cue. */
  liveProgressInTranscript?: boolean;
}) {
  const { t } = useTranslation();
  const projectOf = useProjectLookup();
  const project = session.projectId
    ? { id: session.projectId, name: projectOf(session.projectId)?.name || session.projectId }
    : null;
  const computerId = session.computerId ?? (computer ? stableComputerId(computer) : null);
  const computerOffline = Boolean(computer && (!computer.online || computer.stale));
  // The badge reads a queued run inside its grace as running, like the rail.
  const now = useQueueClock(useMemo(() => [session], [session]));
  const reading = { now, nodeOffline: computerOffline };
  const names = participants.length ? participants.map((participant) => participant.displayName).join(" · ") : agentName;
  const contextLabel = t("thread.band_label");
  const title = session.title?.trim() || session.taskGoal || contextLabel;

  const activityState = task ? null : threadActivityState(session, reading);
  const showStatusBadge = !task && activityState !== "ready" && !(
    liveProgressInTranscript
    && (activityState === "queued" || activityState === "starting" || activityState === "running")
  );
  const hasDetails = Boolean(project || names || computerId);
  if (!task && !showStatusBadge && !hasDetails) return null;

  return (
    <div className="thread-meta flex items-center gap-(--sp-3) min-w-0" aria-label={t("thread.band_label")}>
      {task ? <TaskChip task={task}>{taskStatus}</TaskChip> : showStatusBadge ? <ThreadStatusBadge session={session} reading={reading} /> : null}
      {hasDetails ? (
        <MobileTopbarActions active={mobileActive}>
          <Popover>
            <PopoverTrigger render={(
              <Button type="button" variant="ghost" size="dense" className="thread-details-trigger"
                aria-label={computerOffline ? `${contextLabel} · ${t("thread.node_offline")}` : contextLabel}>
                {computerOffline ? <StatusWarn size={ICON.md} aria-hidden="true" /> : <StatusInfo size={ICON.md} aria-hidden="true" />}
                {computerOffline ? <span className="thread-details-offline">{t("thread.node_offline")}</span> : null}
              </Button>
            )} />
            <PopoverContent align="end" className="thread-details-popover">
              <PopoverTitle className="thread-details-title">{title}</PopoverTitle>
              <dl className="thread-details-list">
                {project ? (
                  <div>
                    <dt>{t("thread.band_project")}</dt>
                    <dd><ProjectLink project={project} onOpen={onOpenProject} /></dd>
                  </div>
                ) : null}
                {names ? (
                  <div>
                    <dt>{t("thread.participants")}</dt>
                    <dd>{names}</dd>
                  </div>
                ) : null}
                {computerId ? (
                  <div>
                    <dt>{t("thread.band_computer")}</dt>
                    <dd><ComputerChip computerId={computerId} node={computer} /></dd>
                  </div>
                ) : null}
              </dl>
            </PopoverContent>
          </Popover>
        </MobileTopbarActions>
      ) : null}
    </div>
  );
}

/**
 * The thread's task and where it stands. It opens a popover with the task's
 * next move and its history in this thread — the moves that once sat between
 * the transcript's turns — which links on to the task record.
 */
function TaskChip({ task, children }: { task: ThreadTaskFact; children: ReactNode }) {
  const { t } = useTranslation();
  const status = t(`backlog.statuses.${task.status}`);
  const label = t("thread.band_task_status", { ref: task.ref, status });
  // A move made from inside the popover (accept, unblock) changes what it
  // describes; close it then, and focus goes back to the chip.
  const [open, setOpen] = useState(false);
  useKeyChange(task.status, () => setOpen(false));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="thread-meta-chip thread-meta-task" title={label} data-status={task.status}>
        <TaskStatusIcon status={task.status} />
        <span className="sr-only">{t("thread.band_task")}: </span>
        <span className="thread-meta-ref" translate="no">{task.ref}</span>
        <span className="thread-meta-status">{status}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="task-status-popover">{children}</PopoverContent>
    </Popover>
  );
}

function ProjectLink({ project, onOpen }: {
  project: { id: string; name: string };
  onOpen: (projectId: string) => void;
}) {
  const href = pathForAppState({
    route: "projects",
    mobileView: "chat",
    sessionId: null,
    projectId: project.id,
  });
  return (
    <a
      href={href}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        onOpen(project.id);
      }}
    >
      {project.name}
    </a>
  );
}

/**
 * The machine the thread is pinned to, with its liveness.
 *
 * Same vocabulary as every other computer readout in the app: the ownership
 * glyph (cloud / laptop) says whose machine it is, the presence dot says
 * whether it is there right now. A computer the fleet no longer lists keeps
 * its id and reads offline — the fact outlives the record.
 */
function ComputerChip({ computerId, node }: {
  computerId: string;
  node: DaemonNodeMonitorRecord | null;
}) {
  const { t } = useTranslation();
  const ownership = node ? nodeOwnershipProfile(node) : null;
  const online = Boolean(node?.online) && !node?.stale;
  const name = (node && "displayName" in node && typeof node.displayName === "string" && node.displayName.trim())
    || computerId.replace(/^device:[^:]+:/, "");
  const presenceLabel = online ? t("nodes.presence_online") : t("nodes.presence_offline");
  return (
    <span
      className="thread-meta-chip thread-meta-computer"
      data-ownership={ownership ?? undefined}
    >
      <span className="adm-presence" data-online={online ? "true" : "false"} aria-hidden="true" />
      <NodeOwnershipIcon ownership={ownership ?? "pending"} size={ICON.sm} aria-hidden="true" />
      <span><span translate="no">{name}</span> · {presenceLabel}</span>
    </span>
  );
}
